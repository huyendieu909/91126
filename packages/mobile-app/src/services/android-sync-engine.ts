/**
 * Engine đồng bộ phía Android cho FolderSync Mobile, triển khai giao thức `list-file.md`:
 * - Quét nhanh (`readAndroidLocalListFast`) để hiển thị UI và quét đầy đủ kèm SHA-256 (`scanAndroidLocalFolder`) khi đồng bộ.
 * - Quản lý đa vùng (discover, join/create, activate, leave, remove devices, rename, vote delete quorum >= 2/3).
 * - Safety Guard chống mất thư mục (`MISSING_LOCAL_FOLDER`) và xóa hàng loạt (`MASS_DELETE_GUARD`).
 * - Ephemeral Relay tự hủy file tạm trên Drive sau khi mọi thành viên đã đồng bộ, Dual-Bar Progress và thông báo Telegram.
 */
import {
  DEFAULT_ZONE_ID,
  DEFAULT_ZONE_NAME,
  DISK_MIN_METADATA_BYTES,
  DISK_SAFETY_MARGIN_BYTES,
  LIST_FILE_NAME,
  SyncProgressTracker,
  ZONES_REGISTRY_FILE_NAME,
  buildZoneSafetyAlertMessage,
  calculateRequiredDownloadBytes,
  computeZoneDeleteQuorum,
  diffListFiles,
  evaluateMassDeleteGuard,
  formatDiskBytes,
  isCloudQuotaExceededError,
  isDiskSpaceError,
  parseListFile,
  parseZonesRegistry,
  serializeListFile,
  serializeZonesRegistry,
  slugifyZoneId,
  type ActiveTransferTransport,
  type FileIndexEntry,
  type ListFileDocument,
  type LocalZoneBinding,
  type ReachableLanPeer,
  type SwitchFolderMode,
  type SyncProgress,
  type SyncProgressPhase,
  type SyncRunSummary,
  type TransferRuntimeStatus,
  type ZoneDeleteQuorumInfo,
  type ZoneSafetyAlert,
  type ZoneSafetyResolutionAction,
  type ZonesRegistryDocument,
} from '@foldersync/shared';
import {
  getValidMobileAccessToken,
  loadMobileConfig,
  patchMobileConfig,
  saveMobileConfig,
  type MobileAppState,
} from '../storage/mobile-config';
import {
  MissingLocalFolderError,
  base64ToUint8Array,
  computeSha256HexFromBase64,
  copyDirectoryFilesFlat,
  deletePlatformFile,
  getPlatformFreeDiskBytes,
  downloadFromLanPeerAsBase64,
  downloadUrlAsBase64,
  getBase64ByteLength,
  isWebSimulator,
  probeMobileLanPeers,
  readPlatformFileBase64,
  recreatePlatformDirectory,
  requestSyncDirectoryUri,
  scanPlatformDirectoryFast,
  uploadBase64ToLanPeer,
  writePlatformFile,
  yieldToUi,
} from '../storage/platform-fs';

const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const WORKSPACE_FOLDER_NAME = '.FolderSync_Workspace';
const TRANSFER_CONCURRENCY = 8;

/** Tạo object `SyncProgress` chuẩn hóa phần trăm cho các bước trước/sau pha truyền tải file. */
function makeProgress(
  phase: SyncProgressPhase,
  current = 0,
  total = 0,
  currentPath?: string | null,
  message?: string,
): SyncProgress {
  const percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
  return { phase, current, total, currentPath, message, percent };
}

/** Chạy danh sách tác vụ bất đồng bộ theo pool giới hạn `concurrency` worker để tránh quá tải mạng/JS thread. */
async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
}

/**
 * Mở hộp thoại chọn thư mục đồng bộ mới và cập nhật binding cho vùng đang hoạt động.
 * Hỗ trợ 2 chế độ: `POINT_ONLY` (reset revision/baseline để đồng bộ lại) hoặc `COPY_EXISTING` (chép sẵn file cũ).
 */
export async function pickAndSwitchAndroidSyncFolder(
  mode: SwitchFolderMode,
): Promise<{ updatedState: MobileAppState; copiedCount: number } | null> {
  const newDirUri = await requestSyncDirectoryUri();
  if (!newDirUri) {
    return null;
  }

  const current = await loadMobileConfig();
  const prevDirUri = current.syncDirectoryUri;
  let copiedCount = 0;

  if (mode === 'COPY_EXISTING' && prevDirUri && prevDirUri !== newDirUri) {
    copiedCount = await copyDirectoryFilesFlat(prevDirUri, newDirUri);
  }

  const activeZoneId = current.activeZoneId || DEFAULT_ZONE_ID;
  const nextZones = [...(current.zones ?? [])];
  const zIdx = nextZones.findIndex((z) => z.zoneId === activeZoneId);
  if (zIdx >= 0) {
    nextZones[zIdx] = {
      ...nextZones[zIdx],
      joined: true,
      localFolderPath: newDirUri,
      lastSyncedRevision: mode === 'POINT_ONLY' ? 0 : nextZones[zIdx].lastSyncedRevision,
    };
  } else {
    nextZones.push({
      zoneId: activeZoneId,
      zoneName: activeZoneId === DEFAULT_ZONE_ID ? DEFAULT_ZONE_NAME : activeZoneId,
      joined: true,
      localFolderPath: newDirUri,
      driveFolderId: current.googleAuth.driveRootFolderId,
      listFileDriveId: current.googleAuth.listFileDriveId,
      lastSyncedRevision: 0,
      lastSyncedAt: null,
      memberDevices: [current.deviceName],
    });
  }

  const updatedState: MobileAppState = {
    ...current,
    syncDirectoryUri: newDirUri,
    zones: nextZones,
    baselineHashes: mode === 'POINT_ONLY' ? {} : current.baselineHashes,
    lastSyncedRevision: mode === 'POINT_ONLY' ? 0 : current.lastSyncedRevision,
  };

  await saveMobileConfig(updatedState);
  return { updatedState, copiedCount };
}

/**
 * Quét đầy đủ thư mục cục bộ trên Android/Web-Sim, tính SHA-256 cho mọi file đang có và đối chiếu với
 * `list-file.md` cũ để giữ nguyên metadata file không đổi hoặc đánh dấu `DELETED` cho file đã bị xóa.
 */
export async function scanAndroidLocalFolder(
  directoryUri: string,
  deviceName: string,
  options?: {
    requireExisting?: boolean;
    statCache?: Record<string, { size: number; modifiedAt: string; sha256: string }>;
  },
): Promise<{
  doc: ListFileDocument;
  uriMap: Map<string, string>;
  nextStatCache: Record<string, { size: number; modifiedAt: string; sha256: string }>;
}> {
  // Quét nhanh URI & metadata trước; chỉ đọc Base64 + tính SHA-256 cho file mới hoặc có size/mtime thay đổi
  // để không làm đơ JS thread trên điện thoại khi thư mục có nhiều file lớn.
  const { uriMap, fileMetaList, listFileMarkdown } = await scanPlatformDirectoryFast(directoryUri, {
    requireExisting: options?.requireExisting,
    includeStat: true,
  });

  let existingDoc: ListFileDocument = {
    lastUpdatedAt: new Date(0).toISOString(),
    updatedByDevice: deviceName,
    revision: 0,
    entries: [],
  };

  if (listFileMarkdown) {
    try {
      existingDoc = parseListFile(listFileMarkdown);
    } catch {
      // Ignore parse error or unreadable list-file.md
    }
  }

  const prevMap = new Map<string, FileIndexEntry>();
  for (const e of existingDoc.entries) {
    prevMap.set(e.relativePath, e);
  }

  const seen = new Set<string>();
  const hashedEntries = new Array<FileIndexEntry | null>(fileMetaList.length);
  const statCache = options?.statCache ?? {};
  const nextStatCache: Record<string, { size: number; modifiedAt: string; sha256: string }> = {};

  await runWithConcurrency(fileMetaList, 2, async (meta, idx) => {
    const prev = prevMap.get(meta.relPath);
    const cachedStat = statCache[meta.relPath];
    const metaSizeOk = typeof meta.size === 'number' && prev && meta.size === prev.size;
    const metaMtimeOk =
      Boolean(meta.modifiedAt) &&
      Boolean(prev?.modifiedAt) &&
      Math.abs(Date.parse(meta.modifiedAt!) - Date.parse(prev!.modifiedAt)) <= 2000;

    // M4: Khớp theo localFileStatCache (kể cả file tải từ PC về có mtime Android khác với mtime nguồn)
    if (
      cachedStat &&
      typeof meta.size === 'number' &&
      meta.size === cachedStat.size &&
      meta.modifiedAt &&
      Math.abs(Date.parse(meta.modifiedAt) - Date.parse(cachedStat.modifiedAt)) <= 2000
    ) {
      nextStatCache[meta.relPath] = cachedStat;
      if (prev && prev.status === 'ACTIVE' && prev.sha256 === cachedStat.sha256) {
        hashedEntries[idx] = prev;
      } else {
        hashedEntries[idx] = {
          relativePath: meta.relPath,
          sha256: cachedStat.sha256,
          size: cachedStat.size,
          modifiedAt: prev?.modifiedAt ?? cachedStat.modifiedAt,
          status: 'ACTIVE',
          updatedBy: prev?.updatedBy ?? deviceName,
          driveFileId: prev?.driveFileId ?? '-',
          syncedDevices: prev?.syncedDevices ?? [deviceName],
        };
      }
      return;
    }

    // Fast-path: file chưa thay đổi size & mtime so với list-file.md cục bộ -> bỏ qua đọc & hash
    if (prev && prev.status === 'ACTIVE' && prev.sha256 !== '-' && metaSizeOk && metaMtimeOk) {
      hashedEntries[idx] = prev;
      if (typeof meta.size === 'number' && meta.modifiedAt) {
        nextStatCache[meta.relPath] = {
          size: meta.size,
          modifiedAt: meta.modifiedAt,
          sha256: prev.sha256,
        };
      }
      return;
    }

    const fileUri = uriMap.get(meta.relPath);
    if (!fileUri) {
      if (prev && prev.status === 'ACTIVE') {
        hashedEntries[idx] = prev;
      }
      return;
    }

    await yieldToUi();
    let base64Content: string;
    try {
      base64Content = await readPlatformFileBase64(directoryUri, fileUri, meta.relPath);
    } catch {
      // C3: Lỗi đọc SAF tạm thời tuyệt đối không được bỏ qua làm phát sinh tombstone DELETED giả
      if (prev && prev.status === 'ACTIVE') {
        hashedEntries[idx] = prev;
      }
      return;
    }

    const exactSize = getBase64ByteLength(base64Content);
    await yieldToUi();
    const sha256 = await computeSha256HexFromBase64(base64Content);
    await yieldToUi();

    if (meta.modifiedAt) {
      nextStatCache[meta.relPath] = {
        size: exactSize,
        modifiedAt: meta.modifiedAt,
        sha256,
      };
    }

    // Nếu nội dung SHA-256 trùng khớp với entry ACTIVE cũ thì giữ nguyên metadata để tránh đổi modifiedAt giả
    if (prev && prev.status === 'ACTIVE' && prev.sha256 === sha256) {
      hashedEntries[idx] = {
        ...prev,
        size: exactSize,
        modifiedAt: meta.modifiedAt ?? prev.modifiedAt,
      };
    } else {
      hashedEntries[idx] = {
        relativePath: meta.relPath,
        sha256,
        size: exactSize,
        modifiedAt: meta.modifiedAt ?? new Date().toISOString(),
        status: 'ACTIVE',
        updatedBy: deviceName,
        driveFileId: '-',
        syncedDevices: [deviceName],
      };
    }
  });

  const nextEntries: FileIndexEntry[] = [];
  for (let i = 0; i < fileMetaList.length; i++) {
    const meta = fileMetaList[i];
    const entry = hashedEntries[i];
    if (!entry) continue;
    seen.add(meta.relPath);
    nextEntries.push(entry);
  }

  const nowIso = new Date().toISOString();
  for (const [relPath, prev] of prevMap.entries()) {
    if (!seen.has(relPath)) {
      if (prev.status === 'ACTIVE') {
        // Nếu thiết bị này chưa từng tải file đó về (`syncedDevices` không chứa `deviceName`) thì không đánh dấu DELETED
        if (prev.syncedDevices && !prev.syncedDevices.includes(deviceName)) {
          continue;
        }
        nextEntries.push({
          relativePath: relPath,
          sha256: '-',
          size: 0,
          modifiedAt: nowIso,
          status: 'DELETED',
          updatedBy: deviceName,
          driveFileId: '-',
        });
      } else {
        nextEntries.push(prev);
      }
    }
  }

  return {
    doc: {
      lastUpdatedAt: nowIso,
      updatedByDevice: deviceName,
      revision: existingDoc.revision,
      entries: nextEntries,
    },
    uriMap,
    nextStatCache,
  };
}

/**
 * Đọc nhanh danh sách file cục bộ và list-file.md để render / chuyển vùng mượt,
 * bỏ qua bước đọc Base64 và tính SHA-256 nặng nề cho tới khi người dùng bấm Đồng bộ.
 */
export async function readAndroidLocalListFast(
  directoryUri: string,
  deviceName: string,
  options?: { requireExisting?: boolean },
): Promise<{ doc: ListFileDocument; uriMap: Map<string, string> }> {
  const { uriMap, fileMetaList, listFileMarkdown } = await scanPlatformDirectoryFast(
    directoryUri,
    options,
  );

  const nowIso = new Date().toISOString();
  let existingDoc: ListFileDocument = {
    lastUpdatedAt: new Date(0).toISOString(),
    updatedByDevice: deviceName,
    revision: 0,
    entries: [],
  };

  if (listFileMarkdown) {
    try {
      existingDoc = parseListFile(listFileMarkdown);
    } catch {
      // Ignore parse error
    }
  }

  const prevMap = new Map<string, FileIndexEntry>();
  for (const e of existingDoc.entries) {
    prevMap.set(e.relativePath, e);
  }

  const nextEntries: FileIndexEntry[] = [];
  for (const meta of fileMetaList) {
    const prev = prevMap.get(meta.relPath);
    if (prev && prev.status === 'ACTIVE') {
      nextEntries.push(prev);
    } else {
      nextEntries.push({
        relativePath: meta.relPath,
        sha256: '-',
        size: meta.size ?? 0,
        modifiedAt: meta.modifiedAt ?? nowIso,
        status: 'ACTIVE',
        updatedBy: deviceName,
        driveFileId: '-',
        syncedDevices: [deviceName],
      });
    }
  }

  return {
    doc: {
      lastUpdatedAt: existingDoc.lastUpdatedAt,
      updatedByDevice: existingDoc.updatedByDevice,
      revision: existingDoc.revision,
      knownDevices: existingDoc.knownDevices,
      entries: nextEntries.sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
    },
    uriMap,
  };
}

/** Tìm hoặc tạo mới thư mục gốc `.FolderSync_Workspace` trên Google Drive. */
async function ensureDriveWorkspace(state: MobileAppState): Promise<string> {
  if (state.googleAuth.driveRootFolderId) {
    return state.googleAuth.driveRootFolderId;
  }
  const token = state.googleAuth.accessToken;
  if (!token) throw new Error('Chưa đăng nhập tài khoản Google.');

  const q = `name = '${WORKSPACE_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const searchRes = await fetch(
    `${DRIVE_FILES_API}?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
  if (searchData.files && searchData.files.length > 0) {
    return searchData.files[0].id;
  }

  const createRes = await fetch(DRIVE_FILES_API, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: WORKSPACE_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
  const created = (await createRes.json()) as { id: string };
  return created.id;
}

/**
 * Đẩy nội dung văn bản hoặc Base64 lên Google Drive bằng multipart upload.
 * Nếu có callback `onProgress` và môi trường hỗ trợ `XMLHttpRequest`, ưu tiên dùng XHR để đo tiến độ upload theo byte.
 */
async function uploadTextOrBase64ToDrive(
  token: string,
  fileName: string,
  mimeType: string,
  content: string,
  isBase64: boolean,
  parentFolderId: string,
  existingFileId?: string,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
  expectedFileBytes?: number,
): Promise<string> {
  const boundary = `foldersync_rn_${Date.now()}`;
  const metadata = existingFileId ? { name: fileName } : { name: fileName, parents: [parentFolderId] };
  const transferHeader = isBase64 ? 'Content-Transfer-Encoding: base64\r\n' : '';
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(
      metadata,
    )}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n${transferHeader}\r\n${content}\r\n--${boundary}--`;

  const url = existingFileId
    ? `${DRIVE_UPLOAD_API}/${existingFileId}?uploadType=multipart&fields=id`
    : `${DRIVE_UPLOAD_API}?uploadType=multipart&fields=id`;
  const method = existingFileId ? 'PATCH' : 'POST';

  if (onProgress && typeof XMLHttpRequest !== 'undefined') {
    const targetTotal =
      expectedFileBytes && expectedFileBytes > 0 ? expectedFileBytes : body.length;
    onProgress(0, targetTotal);

    return new Promise<string>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, url, true);
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.setRequestHeader('Content-Type', `multipart/related; boundary=${boundary}`);

      xhr.upload.onprogress = (ev) => {
        const denom = ev.lengthComputable && ev.total > 0 ? ev.total : body.length;
        const ratio = denom > 0 ? Math.min(1, ev.loaded / denom) : 0;
        onProgress(Math.round(ratio * targetTotal), targetTotal);
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(targetTotal, targetTotal);
          try {
            const parsed = JSON.parse(xhr.responseText) as { id: string };
            resolve(parsed.id);
          } catch {
            reject(new Error('Không đọc được phản hồi ID file từ Google Drive.'));
          }
          return;
        }
        reject(
          new Error(`Upload Google Drive thất bại (HTTP ${xhr.status}): ${xhr.responseText}`),
        );
      };

      xhr.onerror = () => {
        reject(new Error('Lỗi kết nối mạng khi đẩy file lên Google Drive.'));
      };
      xhr.onabort = () => {
        reject(new Error('Quá trình đẩy file lên Google Drive đã bị hủy.'));
      };

      xhr.send(body);
    });
  }

  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  if (!res.ok) {
    const errText = await res.text();
    if (isCloudQuotaExceededError(errText)) {
      throw new Error(
        'Google Drive đã đầy dung lượng (storageQuotaExceeded). Hãy dọn bớt Google Drive, kiểm tra xem có thiết bị nào đang đầy bộ nhớ/offline làm kẹt tự dọn relay không, hoặc chuyển tạm sang chế độ Chỉ mạng LAN.',
      );
    }
    throw new Error(`Upload Google Drive thất bại: ${errText}`);
  }
  const data = (await res.json()) as { id: string };
  return data.id;
}

/** Tìm hoặc tạo thư mục `Zone_<zoneId>` trên Drive (Default Zone dùng thẳng `rootFolderId`). */
async function ensureZoneDriveFolder(
  token: string,
  rootFolderId: string,
  zoneId: string,
  zoneName: string,
): Promise<string> {
  if (!zoneId || zoneId === DEFAULT_ZONE_ID) {
    return rootFolderId;
  }
  const folderDisplayName = `Zone_${zoneId}`;
  const q = `name = '${folderDisplayName}' and '${rootFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const searchRes = await fetch(
    `${DRIVE_FILES_API}?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
  if (searchData.files && searchData.files.length > 0) {
    return searchData.files[0].id;
  }

  const createRes = await fetch(DRIVE_FILES_API, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: folderDisplayName,
      description: zoneName,
      parents: [rootFolderId],
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
  const created = (await createRes.json()) as { id: string };
  return created.id;
}

/** Đọc file `zones-registry.json` trên Drive để biết danh sách vùng đồng bộ và thành viên toàn mạng. */
async function readDriveZonesRegistry(
  token: string,
  rootFolderId: string,
): Promise<{ doc: ZonesRegistryDocument; fileId: string | null }> {
  const q = `name = '${ZONES_REGISTRY_FILE_NAME}' and '${rootFolderId}' in parents and trashed = false`;
  const searchRes = await fetch(
    `${DRIVE_FILES_API}?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
  const fileId = searchData.files?.[0]?.id ?? null;
  if (!fileId) {
    return { doc: { updatedAt: new Date(0).toISOString(), zones: [] }, fileId: null };
  }
  const res = await fetch(`${DRIVE_FILES_API}/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    return { doc: { updatedAt: new Date(0).toISOString(), zones: [] }, fileId };
  }
  return { doc: parseZonesRegistry(await res.text()), fileId };
}

/** Quét danh sách vùng từ `zones-registry.json` trên Drive và đồng bộ trạng thái vào cấu hình cục bộ. */
export async function discoverAndroidZones(): Promise<MobileAppState> {
  const initialState = await loadMobileConfig();
  const { token, updatedState: state } = await getValidMobileAccessToken(initialState);
  const rootFolderId = await ensureDriveWorkspace(state);
  const { doc: reg } = await readDriveZonesRegistry(token, rootFolderId);

  const localMap = new Map<string, LocalZoneBinding>();
  for (const z of state.zones ?? []) {
    localMap.set(z.zoneId, { ...z });
  }

  const remoteIds = new Set(reg.zones.map((rz) => rz.zoneId));
  const hasRemoteRegistry = reg.updatedAt !== new Date(0).toISOString();

  for (const rz of reg.zones) {
    const existing = localMap.get(rz.zoneId);
    if (existing) {
      localMap.set(rz.zoneId, {
        ...existing,
        zoneName: rz.zoneName || existing.zoneName,
        description: rz.description ?? existing.description,
        driveFolderId: rz.driveFolderId || existing.driveFolderId,
        listFileDriveId: rz.listFileDriveId ?? existing.listFileDriveId,
        memberDevices: rz.memberDevices,
        deleteVotes: rz.deleteVotes ?? [],
      });
    } else {
      localMap.set(rz.zoneId, {
        zoneId: rz.zoneId,
        zoneName: rz.zoneName,
        description: rz.description,
        joined: false,
        localFolderPath: null,
        driveFolderId: rz.driveFolderId,
        listFileDriveId: rz.listFileDriveId,
        lastSyncedRevision: 0,
        lastSyncedAt: null,
        memberDevices: rz.memberDevices,
        deleteVotes: rz.deleteVotes ?? [],
      });
    }
  }

  let activeZoneDeleted = false;
  const nextSafetyAlerts = { ...(state.safetyAlerts ?? {}) };
  if (hasRemoteRegistry) {
    for (const zId of [...localMap.keys()]) {
      if (zId !== DEFAULT_ZONE_ID && !remoteIds.has(zId)) {
        localMap.delete(zId);
        delete nextSafetyAlerts[zId];
        if (state.activeZoneId === zId) {
          activeZoneDeleted = true;
        }
      }
    }
  }

  const mergedZones = [...localMap.values()];
  const fallback = mergedZones.find((z) => z.joined && z.localFolderPath);
  const nextState: MobileAppState = {
    ...state,
    activeZoneId: activeZoneDeleted ? (fallback?.zoneId ?? DEFAULT_ZONE_ID) : state.activeZoneId,
    syncDirectoryUri: activeZoneDeleted
      ? (fallback?.localFolderPath ?? null)
      : state.syncDirectoryUri,
    zones: mergedZones,
    safetyAlerts: nextSafetyAlerts,
  };
  await saveMobileConfig(nextState);
  return nextState;
}

/**
 * Chọn thư mục trên điện thoại để tham gia vùng có sẵn hoặc tạo vùng mới.
 * Chặn việc gắn trùng 1 thư mục cho 2 vùng khác nhau để tránh xung đột `list-file.md`.
 */
export async function joinOrCreateAndroidZone(params: {
  zoneId?: string;
  zoneName: string;
  description?: string;
}): Promise<MobileAppState | null> {
  const folderUri = await requestSyncDirectoryUri(params.zoneName);
  if (!folderUri) {
    return null;
  }
  const initialState = await loadMobileConfig();
  const zoneId = params.zoneId || slugifyZoneId(params.zoneName);
  const duplicateZone = (initialState.zones ?? []).find(
    (z) => z.zoneId !== zoneId && z.joined && z.localFolderPath === folderUri,
  );
  if (duplicateZone) {
    throw new Error(
      `Thư mục này đang được gắn cho vùng "${duplicateZone.zoneName}" (${duplicateZone.zoneId}). Hãy chọn thư mục khác để tránh xung đột list-file.md.`,
    );
  }
  let driveFolderId: string | null = null;

  try {
    const { token, updatedState: state } = await getValidMobileAccessToken(initialState);
    const rootFolderId = await ensureDriveWorkspace(state);
    driveFolderId = await ensureZoneDriveFolder(token, rootFolderId, zoneId, params.zoneName);
    const { doc: reg, fileId: regFileId } = await readDriveZonesRegistry(token, rootFolderId);
    const idx = reg.zones.findIndex((z) => z.zoneId === zoneId);
    if (idx >= 0) {
      reg.zones[idx].memberDevices = Array.from(
        new Set([...reg.zones[idx].memberDevices, state.deviceName]),
      );
    } else {
      reg.zones.push({
        zoneId,
        zoneName: params.zoneName,
        description: params.description,
        driveFolderId,
        listFileDriveId: null,
        createdAt: new Date().toISOString(),
        createdBy: state.deviceName,
        memberDevices: [state.deviceName],
      });
    }
    reg.updatedAt = new Date().toISOString();
    await uploadTextOrBase64ToDrive(
      token,
      ZONES_REGISTRY_FILE_NAME,
      'application/json',
      serializeZonesRegistry(reg),
      false,
      rootFolderId,
      regFileId ?? undefined,
    );
  } catch {
    // Allow local zone binding even if offline
  }

  const latest = await loadMobileConfig();
  const existing = (latest.zones ?? []).find((z) => z.zoneId === zoneId);
  const binding: LocalZoneBinding = {
    zoneId,
    zoneName: params.zoneName,
    description: params.description ?? existing?.description,
    joined: true,
    localFolderPath: folderUri,
    driveFolderId: driveFolderId ?? existing?.driveFolderId ?? null,
    listFileDriveId: existing?.listFileDriveId ?? null,
    lastSyncedRevision: 0,
    lastSyncedAt: null,
    memberDevices: Array.from(new Set([...(existing?.memberDevices ?? []), latest.deviceName])),
  };

  const nextZones = [...(latest.zones ?? []).filter((z) => z.zoneId !== zoneId), binding];
  const updatedState: MobileAppState = {
    ...latest,
    activeZoneId: zoneId,
    syncDirectoryUri: folderUri,
    lastSyncedRevision: 0,
    zones: nextZones,
  };
  await saveMobileConfig(updatedState);
  return updatedState;
}

/** Chuyển vùng đang hoạt động trên điện thoại sang một vùng đã tham gia (`joined === true`). */
export async function activateAndroidZone(zoneId: string): Promise<MobileAppState> {
  const current = await loadMobileConfig();
  const target = (current.zones ?? []).find((z) => z.zoneId === zoneId && z.joined);
  if (!target || !target.localFolderPath) {
    throw new Error('Vùng này chưa được chọn thư mục trên điện thoại.');
  }
  const updated: MobileAppState = {
    ...current,
    activeZoneId: zoneId,
    syncDirectoryUri: target.localFolderPath,
    lastSyncedRevision: target.lastSyncedRevision,
    lastSyncedAt: target.lastSyncedAt,
  };
  await saveMobileConfig(updated);
  return updated;
}

/**
 * Gỡ một hoặc nhiều thiết bị khỏi vùng trên `zones-registry.json` và `list-file.md` trên Drive.
 * Nếu sau khi gỡ, số phiếu xóa còn lại đạt quorum >= 2/3 thì tự động xóa luôn thư mục vùng trên Drive;
 * ngược lại kích hoạt Ephemeral Relay Auto-Purge & dọn tombstone `DELETED` cho các thành viên còn lại.
 */
async function removeDevicesFromRemoteZone(
  initialState: MobileAppState,
  zoneId: string,
  deviceNames: string[],
): Promise<{
  purgedRelayCount: number;
  purgedTombstoneCount: number;
  listFileId: string | null;
  zoneDeleted: boolean;
}> {
  const removedSet = new Set(deviceNames.map((d) => d.trim()).filter(Boolean));
  if (removedSet.size === 0) {
    return { purgedRelayCount: 0, purgedTombstoneCount: 0, listFileId: null, zoneDeleted: false };
  }

  const { token, updatedState: state } = await getValidMobileAccessToken(initialState);
  const rootFolderId = await ensureDriveWorkspace(state);

  // 1. Update zones-registry.json (và tự xóa vùng nếu tỷ lệ phiếu còn lại đạt >= 2/3)
  let zoneDeleted = false;
  const { doc: reg, fileId: regFileId } = await readDriveZonesRegistry(token, rootFolderId);
  const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
  if (rIdx >= 0) {
    const nextMembers = (reg.zones[rIdx].memberDevices ?? []).filter((d) => !removedSet.has(d));
    const nextVotes = (reg.zones[rIdx].deleteVotes ?? []).filter((d) => !removedSet.has(d));
    reg.zones[rIdx].memberDevices = nextMembers;
    reg.zones[rIdx].deleteVotes = nextVotes;
    reg.updatedAt = new Date().toISOString();

    const quorum = computeZoneDeleteQuorum(nextMembers, nextVotes);
    if (zoneId !== DEFAULT_ZONE_ID && nextVotes.length > 0 && quorum.reached) {
      const targetFolderId = reg.zones[rIdx].driveFolderId;
      if (targetFolderId && targetFolderId !== rootFolderId) {
        await fetch(`${DRIVE_FILES_API}/${targetFolderId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => undefined);
      }
      reg.zones = reg.zones.filter((z) => z.zoneId !== zoneId);
      zoneDeleted = true;
    }

    await uploadTextOrBase64ToDrive(
      token,
      ZONES_REGISTRY_FILE_NAME,
      'application/json',
      serializeZonesRegistry(reg),
      false,
      rootFolderId,
      regFileId ?? undefined,
    );
  }

  if (zoneDeleted) {
    return { purgedRelayCount: 0, purgedTombstoneCount: 0, listFileId: null, zoneDeleted: true };
  }

  // 2. Update zone's list-file.md + trigger Ephemeral Relay Auto-Purge & DELETED cleanup
  const zoneObj = (state.zones ?? []).find((z) => z.zoneId === zoneId);
  const targetZoneFolderId = await ensureZoneDriveFolder(
    token,
    rootFolderId,
    zoneId,
    zoneObj?.zoneName || DEFAULT_ZONE_NAME,
  );
  let listFileId =
    zoneId === DEFAULT_ZONE_ID
      ? state.googleAuth.listFileDriveId
      : (zoneObj?.listFileDriveId ?? null);
  if (!listFileId) {
    const q = `name = '${LIST_FILE_NAME}' and '${targetZoneFolderId}' in parents and trashed = false`;
    const searchRes = await fetch(
      `${DRIVE_FILES_API}?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
    listFileId = searchData.files?.[0]?.id ?? null;
  }

  let purgedRelayCount = 0;
  let purgedTombstoneCount = 0;

  if (listFileId) {
    const res = await fetch(`${DRIVE_FILES_API}/${listFileId}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.ok) {
      const remoteDoc = parseListFile(await res.text());
      const nextKnown = (remoteDoc.knownDevices ?? []).filter((d) => !removedSet.has(d));
      const nextEntries: FileIndexEntry[] = [];

      for (const e of remoteDoc.entries) {
        const filteredSynced = (e.syncedDevices ?? [e.updatedBy]).filter(
          (d) => !removedSet.has(d),
        );
        if (nextKnown.length >= 2 && nextKnown.every((dev) => filteredSynced.includes(dev))) {
          if (e.status === 'DELETED') {
            purgedTombstoneCount += 1;
            continue;
          }
          if (
            e.status === 'ACTIVE' &&
            e.driveFileId &&
            e.driveFileId !== '-' &&
            !e.requestUpload
          ) {
            await fetch(`${DRIVE_FILES_API}/${e.driveFileId}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            }).catch(() => undefined);
            nextEntries.push({
              ...e,
              driveFileId: '-',
              syncedDevices: filteredSynced,
              requestUpload: false,
            });
            purgedRelayCount += 1;
            continue;
          }
        }
        nextEntries.push({
          ...e,
          syncedDevices: filteredSynced,
        });
      }

      const nextDoc: ListFileDocument = {
        ...remoteDoc,
        lastUpdatedAt:
          purgedRelayCount + purgedTombstoneCount > 0
            ? new Date().toISOString()
            : remoteDoc.lastUpdatedAt,
        knownDevices: nextKnown,
        entries: nextEntries,
      };
      listFileId = await uploadTextOrBase64ToDrive(
        token,
        LIST_FILE_NAME,
        'text/markdown',
        serializeListFile(nextDoc),
        false,
        targetZoneFolderId,
        listFileId,
      );
    }
  }

  return { purgedRelayCount, purgedTombstoneCount, listFileId, zoneDeleted: false };
}

/** Rời khỏi một vùng đồng bộ (rút tên thiết bị khỏi Cloud nhưng giữ nguyên file trên điện thoại). */
export async function leaveAndroidZone(zoneId: string): Promise<MobileAppState> {
  const current = await loadMobileConfig();
  const remoteRes = await removeDevicesFromRemoteZone(current, zoneId, [current.deviceName]).catch(
    () => ({ zoneDeleted: false }),
  );

  const latest = await loadMobileConfig();
  const nextZones = remoteRes.zoneDeleted
    ? (latest.zones ?? []).filter((z) => z.zoneId !== zoneId)
    : (latest.zones ?? []).map((z) =>
        z.zoneId === zoneId
          ? {
              ...z,
              joined: false,
              memberDevices: (z.memberDevices ?? []).filter((d) => d !== latest.deviceName),
              deleteVotes: (z.deleteVotes ?? []).filter((d) => d !== latest.deviceName),
            }
          : z,
      );
  const nextSafetyAlerts = { ...(latest.safetyAlerts ?? {}) };
  delete nextSafetyAlerts[zoneId];
  const fallback = nextZones.find((z) => z.joined && z.localFolderPath);
  const updated: MobileAppState = {
    ...latest,
    activeZoneId:
      latest.activeZoneId === zoneId
        ? (fallback?.zoneId ?? DEFAULT_ZONE_ID)
        : latest.activeZoneId,
    syncDirectoryUri:
      latest.activeZoneId === zoneId
        ? (fallback?.localFolderPath ?? null)
        : latest.syncDirectoryUri,
    zones: nextZones,
    safetyAlerts: nextSafetyAlerts,
  };
  await saveMobileConfig(updated);
  return updated;
}

/** Gỡ các thiết bị khác khỏi vùng hiện tại và cập nhật lại trạng thái vùng + safetyAlerts cục bộ. */
export async function removeAndroidZoneDevices(
  zoneId: string,
  deviceNames: string[],
): Promise<{
  updatedState: MobileAppState;
  removedDevices: string[];
  purgedRelayCount: number;
  purgedTombstoneCount: number;
  zoneDeleted: boolean;
}> {
  const current = await loadMobileConfig();
  const removedDevices = Array.from(
    new Set(
      deviceNames
        .map((d) => d.trim())
        .filter((d) => Boolean(d) && d !== current.deviceName),
    ),
  );
  if (removedDevices.length === 0) {
    return {
      updatedState: current,
      removedDevices: [],
      purgedRelayCount: 0,
      purgedTombstoneCount: 0,
      zoneDeleted: false,
    };
  }

  const { purgedRelayCount, purgedTombstoneCount, listFileId, zoneDeleted } =
    await removeDevicesFromRemoteZone(current, zoneId, removedDevices);

  const latest = await loadMobileConfig();
  const removedSet = new Set(removedDevices);
  const nextZones = zoneDeleted
    ? (latest.zones ?? []).filter((z) => z.zoneId !== zoneId)
    : (latest.zones ?? []).map((z) =>
        z.zoneId === zoneId
          ? {
              ...z,
              listFileDriveId: listFileId ?? z.listFileDriveId ?? null,
              memberDevices: (z.memberDevices ?? []).filter((d) => !removedSet.has(d)),
              deleteVotes: (z.deleteVotes ?? []).filter((d) => !removedSet.has(d)),
            }
          : z,
      );
  const nextSafetyAlerts = { ...(latest.safetyAlerts ?? {}) };
  if (zoneDeleted) {
    delete nextSafetyAlerts[zoneId];
  }
  const fallback = nextZones.find((z) => z.joined && z.localFolderPath);
  const updatedState: MobileAppState = {
    ...latest,
    activeZoneId:
      zoneDeleted && latest.activeZoneId === zoneId
        ? (fallback?.zoneId ?? DEFAULT_ZONE_ID)
        : latest.activeZoneId,
    syncDirectoryUri:
      zoneDeleted && latest.activeZoneId === zoneId
        ? (fallback?.localFolderPath ?? null)
        : latest.syncDirectoryUri,
    zones: nextZones,
    safetyAlerts: nextSafetyAlerts,
  };
  await saveMobileConfig(updatedState);
  return {
    updatedState,
    removedDevices,
    purgedRelayCount,
    purgedTombstoneCount,
    zoneDeleted,
  };
}

/** Đổi tên hiển thị của vùng đồng bộ trên `zones-registry.json` (Cloud) và cấu hình cục bộ. */
export async function renameAndroidZone(
  zoneId: string,
  newZoneName: string,
): Promise<MobileAppState> {
  const trimmed = newZoneName.trim();
  if (!trimmed) {
    throw new Error('Tên vùng mới không được để trống.');
  }

  const initialState = await loadMobileConfig();
  const { token, updatedState: state } = await getValidMobileAccessToken(initialState);
  const rootFolderId = await ensureDriveWorkspace(state);
  const { doc: reg, fileId: regFileId } = await readDriveZonesRegistry(token, rootFolderId);
  const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
  if (rIdx >= 0) {
    reg.zones[rIdx].zoneName = trimmed;
    reg.updatedAt = new Date().toISOString();
    await uploadTextOrBase64ToDrive(
      token,
      ZONES_REGISTRY_FILE_NAME,
      'application/json',
      serializeZonesRegistry(reg),
      false,
      rootFolderId,
      regFileId ?? undefined,
    );
  }

  const latest = await loadMobileConfig();
  const nextZones = (latest.zones ?? []).map((z) =>
    z.zoneId === zoneId ? { ...z, zoneName: trimmed } : z,
  );
  const updated: MobileAppState = {
    ...latest,
    zones: nextZones,
  };
  await saveMobileConfig(updated);
  return updated;
}

/**
 * Gửi hoặc rút lại phiếu đồng thuận xóa vùng (>= 2/3 thành viên).
 * Không cho phép xóa Default Zone vì đây là vùng chứa cấu hình gốc.
 */
export async function voteDeleteAndroidZone(
  zoneId: string,
  approve = true,
): Promise<{
  deleted: boolean;
  updatedState: MobileAppState;
  quorum: ZoneDeleteQuorumInfo;
}> {
  if (!zoneId || zoneId === DEFAULT_ZONE_ID) {
    throw new Error('Không thể xóa Vùng Mặc Định (Default) vì đang chứa cấu hình gốc.');
  }

  const initialState = await loadMobileConfig();
  const { token, updatedState: state } = await getValidMobileAccessToken(initialState);
  const rootFolderId = await ensureDriveWorkspace(state);
  const { doc: reg, fileId: regFileId } = await readDriveZonesRegistry(token, rootFolderId);
  const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
  const localZone = (state.zones ?? []).find((z) => z.zoneId === zoneId);

  const memberDevices = rIdx >= 0 ? reg.zones[rIdx].memberDevices : (localZone?.memberDevices ?? []);
  const currentVotes = rIdx >= 0 ? (reg.zones[rIdx].deleteVotes ?? []) : (localZone?.deleteVotes ?? []);

  const voteSet = new Set(currentVotes.map((v) => v.trim()).filter(Boolean));
  if (approve) {
    voteSet.add(state.deviceName);
  } else {
    voteSet.delete(state.deviceName);
  }

  const quorum = computeZoneDeleteQuorum(memberDevices, [...voteSet]);

  if (quorum.reached) {
    const driveFolderId = rIdx >= 0 ? reg.zones[rIdx].driveFolderId : localZone?.driveFolderId;
    if (driveFolderId && driveFolderId !== rootFolderId) {
      await fetch(`${DRIVE_FILES_API}/${driveFolderId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => undefined);
    }

    if (rIdx >= 0) {
      reg.zones = reg.zones.filter((z) => z.zoneId !== zoneId);
      reg.updatedAt = new Date().toISOString();
      await uploadTextOrBase64ToDrive(
        token,
        ZONES_REGISTRY_FILE_NAME,
        'application/json',
        serializeZonesRegistry(reg),
        false,
        rootFolderId,
        regFileId ?? undefined,
      );
    }

    const latest = await loadMobileConfig();
    const remaining = (latest.zones ?? []).filter((z) => z.zoneId !== zoneId);
    const nextSafetyAlerts = { ...(latest.safetyAlerts ?? {}) };
    delete nextSafetyAlerts[zoneId];
    const fallback = remaining.find((z) => z.joined && z.localFolderPath);
    const updated: MobileAppState = {
      ...latest,
      activeZoneId:
        latest.activeZoneId === zoneId
          ? (fallback?.zoneId ?? DEFAULT_ZONE_ID)
          : latest.activeZoneId,
      syncDirectoryUri:
        latest.activeZoneId === zoneId
          ? (fallback?.localFolderPath ?? null)
          : latest.syncDirectoryUri,
      zones: remaining,
      safetyAlerts: nextSafetyAlerts,
    };
    await saveMobileConfig(updated);
    return { deleted: true, updatedState: updated, quorum };
  }

  if (rIdx >= 0) {
    reg.zones[rIdx].deleteVotes = quorum.validVotes;
    reg.updatedAt = new Date().toISOString();
    await uploadTextOrBase64ToDrive(
      token,
      ZONES_REGISTRY_FILE_NAME,
      'application/json',
      serializeZonesRegistry(reg),
      false,
      rootFolderId,
      regFileId ?? undefined,
    );
  }

  const latest = await loadMobileConfig();
  const nextZones = (latest.zones ?? []).map((z) =>
    z.zoneId === zoneId
      ? {
          ...z,
          memberDevices,
          deleteVotes: quorum.validVotes,
        }
      : z,
  );
  const updated: MobileAppState = {
    ...latest,
    zones: nextZones,
  };
  await saveMobileConfig(updated);
  return { deleted: false, updatedState: updated, quorum };
}

/**
 * Xử lý cảnh báo Safety Guard (`MISSING_LOCAL_FOLDER` hoặc `MASS_DELETE_GUARD`) theo lựa chọn của người dùng:
 * rời vùng, tạo lại/chọn lại thư mục để khôi phục, chấp nhận xóa thay thế (`bypassMassDeleteGuard`),
 * hoặc khôi phục file cũ bị thiếu từ Cloud nhưng vẫn giữ các file mới thêm.
 */
export async function resolveAndroidZoneSafetyAlert(
  zoneId: string,
  action: ZoneSafetyResolutionAction,
  onProgress?: (progress: SyncProgress | null) => void,
): Promise<{
  updatedState: MobileAppState;
  summary: SyncRunSummary | null;
  document?: ListFileDocument;
  uriMap?: Map<string, string>;
  pausedAlert?: ZoneSafetyAlert | null;
  cancelled?: boolean;
}> {
  const initialState = await loadMobileConfig();
  const zoneObj = (initialState.zones ?? []).find((z) => z.zoneId === zoneId);

  if (action === 'LEAVE_ZONE') {
    const nextAlerts = { ...(initialState.safetyAlerts ?? {}) };
    delete nextAlerts[zoneId];
    await saveMobileConfig({ ...initialState, safetyAlerts: nextAlerts });
    const updatedState = await leaveAndroidZone(zoneId);
    return { updatedState, summary: null };
  }

  if (action === 'RECREATE_AND_RESTORE') {
    const prevUri =
      zoneObj?.localFolderPath ??
      (initialState.activeZoneId === zoneId ? initialState.syncDirectoryUri : null);
    let nextUri = prevUri;

    if (!prevUri || !(await recreatePlatformDirectory(prevUri))) {
      const pickedUri = await requestSyncDirectoryUri(zoneObj?.zoneName);
      if (!pickedUri) {
        return { updatedState: initialState, summary: null, cancelled: true };
      }
      const conflictZone = (initialState.zones ?? []).find(
        (z) => z.zoneId !== zoneId && z.joined && z.localFolderPath === pickedUri,
      );
      if (conflictZone) {
        throw new Error(
          `Thư mục này đang được gắn cho vùng "${conflictZone.zoneName}" (${conflictZone.zoneId}). Hãy chọn thư mục khác.`,
        );
      }
      nextUri = pickedUri;
    }

    const latest = await loadMobileConfig();
    const nextAlerts = { ...(latest.safetyAlerts ?? {}) };
    delete nextAlerts[zoneId];
    const nextZones = (latest.zones ?? []).map((z) =>
      z.zoneId === zoneId ? { ...z, joined: true, localFolderPath: nextUri } : z,
    );
    const nextZoneBaselines = { ...(latest.zoneBaselines ?? {}), [zoneId]: {} };
    await saveMobileConfig({
      ...latest,
      activeZoneId: zoneId,
      syncDirectoryUri: nextUri,
      baselineHashes: {},
      zoneBaselines: nextZoneBaselines,
      zones: nextZones,
      safetyAlerts: nextAlerts,
    });

    const syncRes = await runAndroidSyncNow('SAFETY_RESTORE_FOLDER', onProgress);
    const finalState = await loadMobileConfig();
    return {
      updatedState: finalState,
      summary: syncRes.summary,
      document: syncRes.document,
      uriMap: syncRes.uriMap,
      pausedAlert: syncRes.pausedAlert ?? null,
    };
  }

  if (action === 'REBIND_FOLDER') {
    const pickedUri = await requestSyncDirectoryUri(zoneObj?.zoneName);
    if (!pickedUri) {
      return { updatedState: initialState, summary: null, cancelled: true };
    }
    const latest = await loadMobileConfig();
    const conflictZone = (latest.zones ?? []).find(
      (z) => z.zoneId !== zoneId && z.joined && z.localFolderPath === pickedUri,
    );
    if (conflictZone) {
      throw new Error(
        `Thư mục này đang được gắn cho vùng "${conflictZone.zoneName}" (${conflictZone.zoneId}). Hãy chọn thư mục khác.`,
      );
    }

    const nextAlerts = { ...(latest.safetyAlerts ?? {}) };
    delete nextAlerts[zoneId];
    const nextZones = (latest.zones ?? []).map((z) =>
      z.zoneId === zoneId
        ? { ...z, joined: true, localFolderPath: pickedUri, lastSyncedRevision: 0 }
        : z,
    );
    const nextZoneBaselines = { ...(latest.zoneBaselines ?? {}), [zoneId]: {} };
    await saveMobileConfig({
      ...latest,
      activeZoneId: zoneId,
      syncDirectoryUri: pickedUri,
      lastSyncedRevision: 0,
      baselineHashes: {},
      zoneBaselines: nextZoneBaselines,
      zones: nextZones,
      safetyAlerts: nextAlerts,
    });

    const syncRes = await runAndroidSyncNow('SAFETY_REBIND_FOLDER', onProgress);
    const finalState = await loadMobileConfig();
    return {
      updatedState: finalState,
      summary: syncRes.summary,
      document: syncRes.document,
      uriMap: syncRes.uriMap,
      pausedAlert: syncRes.pausedAlert ?? null,
    };
  }

  if (action === 'CONFIRM_REPLACE_DELETE') {
    const nextAlerts = { ...(initialState.safetyAlerts ?? {}) };
    delete nextAlerts[zoneId];
    const nextZones = (initialState.zones ?? []).find((z) => z.zoneId === zoneId);
    await saveMobileConfig({
      ...initialState,
      activeZoneId: zoneId,
      syncDirectoryUri: nextZones?.localFolderPath ?? initialState.syncDirectoryUri,
      safetyAlerts: nextAlerts,
    });
    const syncRes = await runAndroidSyncNow('SAFETY_CONFIRM_REPLACE', onProgress, {
      bypassMassDeleteGuard: true,
    });
    const finalState = await loadMobileConfig();
    return {
      updatedState: finalState,
      summary: syncRes.summary,
      document: syncRes.document,
      uriMap: syncRes.uriMap,
      pausedAlert: syncRes.pausedAlert ?? null,
    };
  }

  if (action === 'RETRY_AFTER_FREE_SPACE') {
    const prevAlert = initialState.safetyAlerts?.[zoneId];
    const folderUri =
      zoneObj?.localFolderPath ??
      (initialState.activeZoneId === zoneId ? initialState.syncDirectoryUri : null);
    if (folderUri) {
      const freeBytes = await getPlatformFreeDiskBytes(folderUri);
      const neededBytes = prevAlert?.requiredBytes ?? DISK_SAFETY_MARGIN_BYTES;
      if (freeBytes !== null && freeBytes < neededBytes) {
        const updatedAlert: ZoneSafetyAlert = {
          zoneId,
          zoneName: zoneObj?.zoneName || prevAlert?.zoneName || zoneId,
          localFolderPath: folderUri,
          kind: 'LOW_DISK_SPACE',
          detectedAt: prevAlert?.detectedAt ?? new Date().toISOString(),
          message: buildZoneSafetyAlertMessage(
            'LOW_DISK_SPACE',
            zoneObj?.zoneName || prevAlert?.zoneName || zoneId,
            prevAlert?.baselineCount ?? 0,
            0,
            0,
            {
              availableBytes: freeBytes,
              requiredBytes: neededBytes,
              blockedPaths: prevAlert?.blockedPaths ?? [],
            },
          ),
          baselineCount: prevAlert?.baselineCount ?? 0,
          missingCount: 0,
          addedCount: 0,
          sampleMissingPaths: [],
          sampleAddedPaths: [],
          availableBytes: freeBytes,
          requiredBytes: neededBytes,
          blockedPaths: prevAlert?.blockedPaths ?? [],
        };
        const latest = await loadMobileConfig();
        await saveMobileConfig({
          ...latest,
          safetyAlerts: {
            ...(latest.safetyAlerts ?? {}),
            [zoneId]: updatedAlert,
          },
        });
        const finalState = await loadMobileConfig();
        return {
          updatedState: finalState,
          summary: null,
          pausedAlert: updatedAlert,
        };
      }
    }

    const nextAlerts = { ...(initialState.safetyAlerts ?? {}) };
    delete nextAlerts[zoneId];
    await saveMobileConfig({
      ...initialState,
      activeZoneId: zoneId,
      syncDirectoryUri: zoneObj?.localFolderPath ?? initialState.syncDirectoryUri,
      safetyAlerts: nextAlerts,
    });
    const syncRes = await runAndroidSyncNow('SAFETY_RETRY_DISK_SPACE', onProgress);
    const finalState = await loadMobileConfig();
    return {
      updatedState: finalState,
      summary: syncRes.summary,
      document: syncRes.document,
      uriMap: syncRes.uriMap,
      pausedAlert: syncRes.pausedAlert ?? null,
    };
  }

  if (action === 'RESTORE_MISSING_KEEP_NEW') {
    const folderUri =
      zoneObj?.localFolderPath ??
      (initialState.activeZoneId === zoneId ? initialState.syncDirectoryUri : null);
    if (!folderUri) {
      throw new Error('Chưa có thư mục cho vùng này để khôi phục.');
    }

    const fastScan = await scanPlatformDirectoryFast(folderUri, { requireExisting: true });
    const activeSet = new Set(fastScan.fileMetaList.map((f) => f.relPath));

    const prevBaseline = initialState.zoneBaselines?.[zoneId] ?? initialState.baselineHashes ?? {};
    const missingSet = new Set<string>();
    const nextZoneBaseline: Record<string, string> = {};
    for (const [k, v] of Object.entries(prevBaseline)) {
      if (activeSet.has(k)) {
        nextZoneBaseline[k] = v;
      } else {
        missingSet.add(k);
      }
    }

    if (fastScan.listFileMarkdown) {
      try {
        const parsed = parseListFile(fastScan.listFileMarkdown);
        const cleaned = parsed.entries.filter(
          (e) => !(e.status === 'DELETED' && missingSet.has(e.relativePath)),
        );
        if (cleaned.length !== parsed.entries.length) {
          await writePlatformFile(
            folderUri,
            fastScan.uriMap,
            LIST_FILE_NAME,
            serializeListFile({ ...parsed, entries: cleaned }),
            false,
          );
        }
      } catch {
        // Ignore list-file parse error
      }
    }

    const nextAlerts = { ...(initialState.safetyAlerts ?? {}) };
    delete nextAlerts[zoneId];
    await saveMobileConfig({
      ...initialState,
      activeZoneId: zoneId,
      syncDirectoryUri: folderUri,
      baselineHashes: nextZoneBaseline,
      zoneBaselines: {
        ...(initialState.zoneBaselines ?? {}),
        [zoneId]: nextZoneBaseline,
      },
      safetyAlerts: nextAlerts,
    });

    const syncRes = await runAndroidSyncNow('SAFETY_RESTORE_KEEP_NEW', onProgress);
    const finalState = await loadMobileConfig();
    return {
      updatedState: finalState,
      summary: syncRes.summary,
      document: syncRes.document,
      uriMap: syncRes.uriMap,
      pausedAlert: syncRes.pausedAlert ?? null,
    };
  }

  throw new Error(`Hành động xử lý an toàn không hợp lệ: ${String(action)}`);
}

export async function probeAndroidLanPeers(): Promise<{
  transferStatus: TransferRuntimeStatus;
  updatedState: MobileAppState;
}> {
  const initialState = await loadMobileConfig();
  const preferredMode = initialState.transferMode ?? 'AUTO';
  let lanAuthSecret = initialState.lanAuthSecret ?? null;
  let lanPeers = [] as NonNullable<ZonesRegistryDocument['lanPeers']>;
  let workingState = initialState;

  if (initialState.googleAuth.accessToken || initialState.googleAuth.refreshToken) {
    try {
      const { token, updatedState } = await getValidMobileAccessToken(initialState);
      workingState = updatedState;
      const rootFolderId = await ensureDriveWorkspace(workingState);
      const { doc: reg } = await readDriveZonesRegistry(token, rootFolderId);
      if (reg.lanAuthSecret) {
        lanAuthSecret = reg.lanAuthSecret;
      }
      if (Array.isArray(reg.lanPeers)) {
        lanPeers = reg.lanPeers;
      }
    } catch {
      // Vẫn probe bằng desktopBridgeUrl & lanAuthSecret đã lưu khi offline/mạng yếu
    }
  }

  const nowIso = new Date().toISOString();
  let reachablePeers: ReachableLanPeer[] = [];
  let activeTransport: ActiveTransferTransport = 'CLOUD';
  let lastMessage = 'Không thấy thiết bị cùng mạng LAN — tự động dùng Google Drive.';

  if (preferredMode === 'CLOUD_ONLY') {
    activeTransport = 'CLOUD';
    lastMessage = 'Chế độ thủ công: Chỉ dùng Google Drive.';
  } else {
    reachablePeers = await probeMobileLanPeers({
      selfDeviceName: workingState.deviceName,
      peers: lanPeers,
      desktopBridgeUrl: workingState.desktopBridgeUrl,
      lanAuthSecret,
      timeoutMs: 700,
    });
    if (reachablePeers.length > 0) {
      activeTransport = 'LAN';
      lastMessage = `Phát hiện ${reachablePeers.length} thiết bị cùng mạng LAN (${reachablePeers
        .map((p) => `${p.deviceName} ${p.latencyMs}ms`)
        .join(', ')}).`;
    } else if (preferredMode === 'LAN_ONLY') {
      activeTransport = 'IDLE';
      lastMessage = 'Chế độ Chỉ mạng LAN: chưa phát hiện thiết bị nào cùng mạng nội bộ.';
    }
  }

  const transferStatus: TransferRuntimeStatus = {
    preferredMode,
    activeTransport,
    localEndpoints: [],
    reachablePeers,
    lastCheckedAt: nowIso,
    lastMessage,
  };

  const latest = await loadMobileConfig();
  const nextState: MobileAppState = {
    ...latest,
    lanAuthSecret: lanAuthSecret ?? latest.lanAuthSecret ?? null,
    lastTransferStatus: transferStatus,
  };
  await saveMobileConfig(nextState);
  return { transferStatus, updatedState: nextState };
}

/**
 * Chạy một chu kỳ đồng bộ 2 chiều hoàn chỉnh giữa thư mục Android hiện tại và Google Drive:
 * 1. Quét & băm SHA-256 cục bộ (kèm Safety Guard kiểm tra mất thư mục / xóa hàng loạt).
 * 2. Tải `list-file.md` trên Drive, dò thiết bị cùng mạng LAN (`zones-registry.json`), tính diff theo 3 chiều.
 * 3. Tải file mới/cập nhật, đẩy file mới/sửa (ưu tiên LAN Direct, fallback Drive), xử lý `@NEED_UPLOAD`, `.conflict-<device>`, xóa.
 * 4. Tự hủy file relay tạm trên Drive khi mọi `knownDevices` (>= 2) đã nhận đủ, cập nhật `list-file.md` & Telegram.
 */
export async function runAndroidSyncNow(
  reason = 'MANUAL',
  onProgress?: (progress: SyncProgress | null) => void,
  options?: { bypassMassDeleteGuard?: boolean },
): Promise<{
  zoneId: string;
  summary: SyncRunSummary;
  document: ListFileDocument;
  uriMap: Map<string, string>;
  pausedAlert?: ZoneSafetyAlert | null;
  transferStatus?: TransferRuntimeStatus;
}> {
  const report = (progress: SyncProgress | null) => {
    onProgress?.(progress);
  };

  try {
    report(makeProgress('PREPARING', 0, 0, null, 'Đang chuẩn bị đồng bộ...'));
    const initialState = await loadMobileConfig();
    if (!initialState.syncDirectoryUri) {
      throw new Error('Chưa chọn thư mục đồng bộ trên điện thoại.');
    }
    const syncDirectoryUri = initialState.syncDirectoryUri;
    const activeZoneId = initialState.activeZoneId || DEFAULT_ZONE_ID;
    const initialZoneObj = (initialState.zones ?? []).find((z) => z.zoneId === activeZoneId);
    const hadLowDiskBefore = initialState.safetyAlerts?.[activeZoneId]?.kind === 'LOW_DISK_SPACE';
    const initialBaseline =
      initialState.zoneBaselines?.[activeZoneId] ?? initialState.baselineHashes ?? {};
    const baselineKeys = Object.keys(initialBaseline);
    const hasSyncedHistory =
      baselineKeys.length > 0 ||
      (initialZoneObj?.lastSyncedRevision ?? initialState.lastSyncedRevision ?? 0) > 0;

    report(makeProgress('SCANNING', 0, 0, null, 'Đang quét thư mục trên điện thoại...'));
    let localDoc: ListFileDocument;
    let uriMap: Map<string, string>;
    let nextStatCache: Record<string, { size: number; modifiedAt: string; sha256: string }> = {};
    try {
      const scanned = await scanAndroidLocalFolder(syncDirectoryUri, initialState.deviceName, {
        requireExisting: hasSyncedHistory,
        statCache: initialState.localFileStatCache?.[activeZoneId],
      });
      localDoc = scanned.doc;
      uriMap = scanned.uriMap;
      nextStatCache = scanned.nextStatCache;
    } catch (err) {
      if (err instanceof MissingLocalFolderError) {
        const zoneName = initialZoneObj?.zoneName || activeZoneId;
        const alert: ZoneSafetyAlert = {
          zoneId: activeZoneId,
          zoneName,
          localFolderPath: syncDirectoryUri,
          kind: 'MISSING_LOCAL_FOLDER',
          detectedAt: new Date().toISOString(),
          message: buildZoneSafetyAlertMessage(
            'MISSING_LOCAL_FOLDER',
            zoneName,
            baselineKeys.length,
            baselineKeys.length,
            0,
          ),
          baselineCount: baselineKeys.length,
          missingCount: baselineKeys.length,
          addedCount: 0,
          sampleMissingPaths: baselineKeys.slice(0, 10),
          sampleAddedPaths: [],
        };
        const latestBeforeSave = await loadMobileConfig();
        await saveMobileConfig({
          ...latestBeforeSave,
          safetyAlerts: {
            ...(latestBeforeSave.safetyAlerts ?? {}),
            [activeZoneId]: alert,
          },
        });
        const pausedDoc: ListFileDocument = {
          lastUpdatedAt: new Date(0).toISOString(),
          updatedByDevice: initialState.deviceName,
          revision: initialZoneObj?.lastSyncedRevision ?? initialState.lastSyncedRevision ?? 0,
          entries: [],
        };
        return {
          zoneId: activeZoneId,
          summary: {
            reason: `${reason}_PAUSED_MISSING_FOLDER`,
            uploadedCount: 0,
            downloadedCount: 0,
            deletedLocallyCount: 0,
            markedDeletedRemotelyCount: 0,
            conflictsCount: 0,
            revision: pausedDoc.revision,
            completedAt: new Date().toISOString(),
          },
          document: pausedDoc,
          uriMap: new Map(),
          pausedAlert: alert,
        };
      }
      throw err;
    }

    report(makeProgress('PREPARING', 0, 0, null, 'Đang đọc chỉ mục từ Google Drive...'));
    const { token, updatedState: state } = await getValidMobileAccessToken(initialState);

    const rootFolderId = await ensureDriveWorkspace(state);
    const activeZoneObj = (state.zones ?? []).find((z) => z.zoneId === activeZoneId);
    const targetZoneFolderId = await ensureZoneDriveFolder(
      token,
      rootFolderId,
      activeZoneId,
      activeZoneObj?.zoneName || DEFAULT_ZONE_NAME,
    );

    // Locate list-file.md on Google Drive for the active zone
    let listFileId =
      activeZoneId === DEFAULT_ZONE_ID
        ? state.googleAuth.listFileDriveId
        : (activeZoneObj?.listFileDriveId ?? null);
    if (!listFileId) {
      const q = `name = '${LIST_FILE_NAME}' and '${targetZoneFolderId}' in parents and trashed = false`;
      const searchRes = await fetch(
        `${DRIVE_FILES_API}?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
      listFileId = searchData.files?.[0]?.id ?? null;
    }

    let remoteDoc: ListFileDocument = {
      lastUpdatedAt: new Date(0).toISOString(),
      updatedByDevice: 'None',
      revision: 0,
      entries: [],
    };

    if (listFileId) {
      const res = await fetch(`${DRIVE_FILES_API}/${listFileId}?alt=media`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        remoteDoc = parseListFile(await res.text());
      }
    }

    const knownDevicesSet = new Set<string>(remoteDoc.knownDevices ?? []);
    if (
      remoteDoc.updatedByDevice &&
      remoteDoc.updatedByDevice !== 'None' &&
      remoteDoc.updatedByDevice !== 'Unknown'
    ) {
      knownDevicesSet.add(remoteDoc.updatedByDevice);
    }
    const newDeviceJoined = !knownDevicesSet.has(state.deviceName);
    knownDevicesSet.add(state.deviceName);
    const knownDevices = [...knownDevicesSet].sort((a, b) => a.localeCompare(b));

    const localActiveMap = new Map<string, FileIndexEntry>();
    for (const e of localDoc.entries) {
      if (e.status === 'ACTIVE') localActiveMap.set(e.relativePath, e);
    }

    const zoneBaseline = state.zoneBaselines?.[activeZoneId] ?? state.baselineHashes;
    const diff = diffListFiles(localDoc.entries, remoteDoc, zoneBaseline);
    // Kiểm tra Safety Guard: tạm dừng nếu phát hiện mất quá nhiều file so với baseline mà không có cờ bypass
    if (!options?.bypassMassDeleteGuard) {
      const guard = evaluateMassDeleteGuard({ baselineHashes: zoneBaseline, diff });
      if (guard.triggered) {
        const zoneName = activeZoneObj?.zoneName || activeZoneId;
        const alert: ZoneSafetyAlert = {
          zoneId: activeZoneId,
          zoneName,
          localFolderPath: syncDirectoryUri,
          kind: 'MASS_DELETE_GUARD',
          detectedAt: new Date().toISOString(),
          message: buildZoneSafetyAlertMessage(
            'MASS_DELETE_GUARD',
            zoneName,
            guard.baselineCount,
            guard.missingCount,
            guard.addedCount,
          ),
          baselineCount: guard.baselineCount,
          missingCount: guard.missingCount,
          addedCount: guard.addedCount,
          sampleMissingPaths: guard.missingPaths.slice(0, 10),
          sampleAddedPaths: guard.addedPaths.slice(0, 10),
        };
        const latestBeforeSave = await loadMobileConfig();
        await saveMobileConfig({
          ...latestBeforeSave,
          safetyAlerts: {
            ...(latestBeforeSave.safetyAlerts ?? {}),
            [activeZoneId]: alert,
          },
        });
        return {
          zoneId: activeZoneId,
          summary: {
            reason: `${reason}_PAUSED_MASS_DELETE`,
            uploadedCount: 0,
            downloadedCount: 0,
            deletedLocallyCount: 0,
            markedDeletedRemotelyCount: 0,
            conflictsCount: 0,
            revision: remoteDoc.revision,
            completedAt: new Date().toISOString(),
          },
          document: localDoc,
          uriMap,
          pausedAlert: alert,
        };
      }
    }
    report(makeProgress('PREPARING', 0, 0, null, 'Đang tính toán thay đổi cần đồng bộ...'));
    let syncedDevicesAckChanged = false;
    const finalMap = new Map<string, FileIndexEntry>();
    for (const e of remoteDoc.entries) {
      const localMatch = localActiveMap.get(e.relativePath);
      if (e.status === 'ACTIVE' && localMatch && localMatch.sha256 === e.sha256) {
        const prevSynced = e.syncedDevices ?? [e.updatedBy];
        const mergedSynced = Array.from(new Set([...prevSynced, state.deviceName]));
        if (!e.syncedDevices || mergedSynced.length !== prevSynced.length) {
          syncedDevicesAckChanged = true;
        }
        finalMap.set(e.relativePath, {
          ...e,
          syncedDevices: mergedSynced,
        });
      } else if (e.status === 'DELETED' && !localMatch) {
        const prevDelSynced = e.syncedDevices ?? [e.updatedBy];
        const mergedDelSynced = Array.from(new Set([...prevDelSynced, state.deviceName]));
        if (!e.syncedDevices || mergedDelSynced.length !== prevDelSynced.length) {
          syncedDevicesAckChanged = true;
        }
        finalMap.set(e.relativePath, {
          ...e,
          syncedDevices: mergedDelSynced,
        });
      } else {
        finalMap.set(e.relativePath, e);
      }
    }

    let uploadedCount = 0;
    let downloadedCount = 0;
    let deletedLocallyCount = 0;
    let markedDeletedRemotelyCount = 0;
    let conflictsCount = 0;
    let requestedReuploadCount = 0;
    let relayPurgedCount = 0;
    let lanFilesCount = 0;
    let cloudFilesCount = 0;

    // Đọc danh bạ LAN & vùng từ zones-registry.json (1 lần cho cả chu kỳ)
    const preferredMode = state.transferMode ?? 'AUTO';
    let lanAuthSecret = state.lanAuthSecret ?? null;
    let registryLanPeers: NonNullable<ZonesRegistryDocument['lanPeers']> = [];
    let remoteRegistryDoc: ZonesRegistryDocument | null = null;
    let remoteRegistryFileId: string | null = null;
    try {
      const regRes = await readDriveZonesRegistry(token, rootFolderId);
      remoteRegistryDoc = regRes.doc;
      remoteRegistryFileId = regRes.fileId;
      if (regRes.doc.lanAuthSecret) {
        lanAuthSecret = regRes.doc.lanAuthSecret;
      }
      if (Array.isArray(regRes.doc.lanPeers)) {
        registryLanPeers = regRes.doc.lanPeers;
      }
    } catch {
      // Bỏ qua lỗi đọc registry LAN để không chặn đồng bộ Drive
    }

    let allReachableLanPeers: ReachableLanPeer[] = [];
    let probedTransport: ActiveTransferTransport = 'CLOUD';
    let transferMessage = 'Không thấy thiết bị cùng mạng LAN — tự động dùng Google Drive.';
    if (preferredMode === 'CLOUD_ONLY') {
      probedTransport = 'CLOUD';
      transferMessage = 'Chế độ thủ công: Chỉ dùng Google Drive.';
    } else {
      allReachableLanPeers = await probeMobileLanPeers({
        selfDeviceName: state.deviceName,
        peers: registryLanPeers,
        desktopBridgeUrl: state.desktopBridgeUrl,
        lanAuthSecret,
        timeoutMs: 700,
      });
      if (allReachableLanPeers.length > 0) {
        probedTransport = 'LAN';
        transferMessage = `Phát hiện ${allReachableLanPeers.length} thiết bị cùng mạng LAN (${allReachableLanPeers
          .map((p) => `${p.deviceName} ${p.latencyMs}ms`)
          .join(', ')}).`;
      } else if (preferredMode === 'LAN_ONLY') {
        probedTransport = 'IDLE';
        transferMessage = 'Chế độ Chỉ mạng LAN: chưa phát hiện thiết bị nào cùng mạng nội bộ.';
      }
    }

    const zoneLanPeers = allReachableLanPeers.filter(
      (p) => p.zoneIds.length === 0 || p.zoneIds.includes(activeZoneId),
    );

    // Tính trước ứng viên @NEED_UPLOAD & tổng dung lượng cho thanh Tiến độ Tổng xuyên suốt chu kỳ
    const reuploadCandidates = [...finalMap.values()].filter((entry) => {
      if (
        entry.status !== 'ACTIVE' ||
        (entry.driveFileId && entry.driveFileId !== '-') ||
        !entry.requestUpload
      ) {
        return false;
      }
      const localMatch = localActiveMap.get(entry.relativePath);
      const fileUri = uriMap.get(entry.relativePath);
      return Boolean(localMatch && localMatch.sha256 === entry.sha256 && fileUri);
    });

    let overallBytesTotal = 0;
    for (const d of diff.toDownload) {
      if (
        (d.driveFileId && d.driveFileId !== '-') ||
        (preferredMode !== 'CLOUD_ONLY' && zoneLanPeers.length > 0)
      ) {
        overallBytesTotal += d.size ?? 0;
      }
    }
    for (const u of diff.toUpload) {
      if (uriMap.get(u.relativePath)) {
        overallBytesTotal += u.size ?? 0;
      }
    }
    for (const r of reuploadCandidates) {
      overallBytesTotal += r.size ?? 0;
    }

    const overallTotal =
      diff.toDownload.length +
      diff.toDeleteLocally.length +
      diff.toUpload.length +
      reuploadCandidates.length +
      diff.conflicts.length +
      diff.toMarkDeletedRemotely.length;

    // Khởi tạo Dual-Bar Progress Tracker (theo dõi đồng thời thanh Tổng và thanh File hiện tại theo byte)
    const tracker = new SyncProgressTracker({
      overallTotal,
      overallBytesTotal,
      onEmit: (p) => report(p),
    });

    // Delete locally FIRST to free phone storage before downloading new files
    for (const remDel of diff.toDeleteLocally) {
      const existingUri = uriMap.get(remDel.relativePath);
      if (existingUri) {
        await deletePlatformFile(syncDirectoryUri, existingUri, remDel.relativePath);
        uriMap.delete(remDel.relativePath);
      }
      finalMap.set(remDel.relativePath, {
        ...remDel,
        syncedDevices: Array.from(
          new Set([...(remDel.syncedDevices ?? [remDel.updatedBy]), state.deviceName]),
        ),
      });
      deletedLocallyCount += 1;
      tracker.completeTask(
        `del-local:${remDel.relativePath}`,
        'DELETING',
        remDel.relativePath,
        'Đang dọn file đã xóa từ xa...',
        0,
      );
    }

    // Download missing/updated files to Android folder (ưu tiên LAN Direct, fallback Drive hoặc @NEED_UPLOAD)
    let diskFullDetected: {
      availableBytes: number;
      requiredBytes: number;
      blockedPaths: string[];
    } | null = null;
    const recordDiskFull = (availableBytes: number, requiredBytes: number, relPath: string) => {
      if (!diskFullDetected) {
        diskFullDetected = { availableBytes, requiredBytes, blockedPaths: [relPath] };
      } else {
        diskFullDetected.availableBytes = Math.min(diskFullDetected.availableBytes, availableBytes);
        diskFullDetected.requiredBytes = Math.max(diskFullDetected.requiredBytes, requiredBytes);
        diskFullDetected.blockedPaths.push(relPath);
      }
    };

    await runWithConcurrency(diff.toDownload, 4, async (rem) => {
      await yieldToUi();
      const dlKey = `dl:${rem.relativePath}`;
      const expectedBytes = rem.size ?? 0;

      if (diskFullDetected) {
        diskFullDetected.blockedPaths.push(rem.relativePath);
        tracker.resetTransfer(dlKey);
        tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, 'Tạm dừng tải (đầy bộ nhớ)', 0);
        return;
      }

      const requiredBytes = calculateRequiredDownloadBytes(expectedBytes, {
        multiplier: isWebSimulator() ? 1 : 2,
      });
      const freeBytesBefore = await getPlatformFreeDiskBytes(syncDirectoryUri);
      if (freeBytesBefore !== null && freeBytesBefore < requiredBytes) {
        recordDiskFull(freeBytesBefore, requiredBytes, rem.relativePath);
        tracker.resetTransfer(dlKey);
        tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, 'Tạm dừng tải (đầy bộ nhớ)', 0);
        return;
      }

      if (preferredMode !== 'CLOUD_ONLY' && lanAuthSecret && zoneLanPeers.length > 0) {
        const syncedSet = new Set(rem.syncedDevices ?? [rem.updatedBy]);
        const orderedPeers = [...zoneLanPeers].sort((a, b) => {
          const scoreA = a.deviceName === rem.updatedBy ? 2 : syncedSet.has(a.deviceName) ? 1 : 0;
          const scoreB = b.deviceName === rem.updatedBy ? 2 : syncedSet.has(b.deviceName) ? 1 : 0;
          return scoreB - scoreA || a.latencyMs - b.latencyMs;
        });

        for (const peer of orderedPeers) {
          const lanDlMsg = `⚡ Đang tải qua LAN từ ${peer.deviceName}...`;
          tracker.resetTransfer(dlKey);
          tracker.startTransfer(dlKey, 'DOWNLOADING', rem.relativePath, expectedBytes, lanDlMsg, 'LAN');
          try {
            const b64 = await downloadFromLanPeerAsBase64({
              endpoint: peer.endpoint,
              lanAuthSecret,
              zoneId: activeZoneId,
              relativePath: rem.relativePath,
              onProgress: (loaded, total) => {
                tracker.updateTransfer(
                  dlKey,
                  'DOWNLOADING',
                  rem.relativePath,
                  loaded,
                  total > 0 ? total : expectedBytes,
                  lanDlMsg,
                  'LAN',
                );
              },
            });
            await yieldToUi();
            await writePlatformFile(syncDirectoryUri, uriMap, rem.relativePath, b64, true);
            finalMap.set(rem.relativePath, {
              ...rem,
              syncedDevices: Array.from(
                new Set([...(rem.syncedDevices ?? [rem.updatedBy]), state.deviceName]),
              ),
              requestUpload: false,
            });
            downloadedCount += 1;
            lanFilesCount += 1;
            tracker.completeTask(
              dlKey,
              'DOWNLOADING',
              rem.relativePath,
              lanDlMsg,
              expectedBytes,
              'LAN',
            );
            return;
          } catch (err) {
            if (isDiskSpaceError(err)) {
              const curFree = (await getPlatformFreeDiskBytes(syncDirectoryUri)) ?? 0;
              recordDiskFull(curFree, requiredBytes, rem.relativePath);
              tracker.resetTransfer(dlKey);
              tracker.completeTask(
                dlKey,
                'DOWNLOADING',
                rem.relativePath,
                'Tạm dừng tải (đầy bộ nhớ)',
                0,
                'LAN',
              );
              return;
            }
            // Thử peer LAN khác hoặc rơi về Drive nếu ở chế độ AUTO
          }
        }
      }

      if (preferredMode === 'LAN_ONLY') {
        tracker.resetTransfer(dlKey);
        tracker.completeTask(
          dlKey,
          'DOWNLOADING',
          rem.relativePath,
          'Bỏ qua (Chế độ Chỉ mạng LAN)',
          0,
          'LAN',
        );
        return;
      }

      if (!rem.driveFileId || rem.driveFileId === '-') {
        finalMap.set(rem.relativePath, {
          ...rem,
          syncedDevices: (rem.syncedDevices ?? [rem.updatedBy]).filter((d) => d !== state.deviceName),
          requestUpload: true,
        });
        requestedReuploadCount += 1;
        tracker.resetTransfer(dlKey);
        tracker.completeTask(
          dlKey,
          'DOWNLOADING',
          rem.relativePath,
          'Đang gửi yêu cầu cấp lại file...',
          0,
          'CLOUD',
        );
        return;
      }

      const dlMessage = '☁️ Đang tải về điện thoại...';
      tracker.resetTransfer(dlKey);
      tracker.startTransfer(dlKey, 'DOWNLOADING', rem.relativePath, expectedBytes, dlMessage, 'CLOUD');

      try {
        const b64 = await downloadUrlAsBase64(
          `${DRIVE_FILES_API}/${rem.driveFileId}?alt=media`,
          { Authorization: `Bearer ${token}` },
          (loaded, total) => {
            tracker.updateTransfer(
              dlKey,
              'DOWNLOADING',
              rem.relativePath,
              loaded,
              total > 0 ? total : expectedBytes,
              dlMessage,
              'CLOUD',
            );
          },
        );
        await yieldToUi();
        await writePlatformFile(syncDirectoryUri, uriMap, rem.relativePath, b64, true);
        finalMap.set(rem.relativePath, {
          ...rem,
          syncedDevices: Array.from(
            new Set([...(rem.syncedDevices ?? [rem.updatedBy]), state.deviceName]),
          ),
          requestUpload: false,
        });
        downloadedCount += 1;
        cloudFilesCount += 1;
        tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, dlMessage, expectedBytes, 'CLOUD');
      } catch (err) {
        if (isDiskSpaceError(err)) {
          const curFree = (await getPlatformFreeDiskBytes(syncDirectoryUri)) ?? 0;
          recordDiskFull(curFree, requiredBytes, rem.relativePath);
          tracker.resetTransfer(dlKey);
          tracker.completeTask(
            dlKey,
            'DOWNLOADING',
            rem.relativePath,
            'Tạm dừng tải (đầy bộ nhớ)',
            0,
            'CLOUD',
          );
          return;
        }
        // M6: Bỏ qua file lỗi đơn lẻ để chu kỳ đồng bộ không bị sập
        tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, 'Lỗi tải file, thử lại sau', 0, 'CLOUD');
      }
    });

    // Upload new/edited files from Android (ưu tiên LAN Direct, bỏ qua Drive nếu tất cả máy khác đã nhận qua LAN)
    const otherMembers = knownDevices.filter((d) => d !== state.deviceName);
    await runWithConcurrency(diff.toUpload, 3, async (loc) => {
      await yieldToUi();
      const upKey = `up:${loc.relativePath}`;
      const expectedBytes = loc.size ?? 0;
      const fileUri = uriMap.get(loc.relativePath);
      if (!fileUri) {
        tracker.completeTask(upKey, 'UPLOADING', loc.relativePath, 'Bỏ qua file thiếu URI', 0);
        return;
      }

      const prevRemote = finalMap.get(loc.relativePath);
      const baseSha256ForPeer =
        zoneBaseline[loc.relativePath] ||
        (prevRemote && prevRemote.status === 'ACTIVE' && prevRemote.sha256 !== '-'
          ? prevRemote.sha256
          : '');

      let cachedB64: string | null = null;
      let predecodedBytes: Uint8Array<ArrayBuffer> | undefined;
      const getBase64Once = async (): Promise<string> => {
        if (cachedB64 !== null) return cachedB64;
        cachedB64 = await readPlatformFileBase64(syncDirectoryUri, fileUri, loc.relativePath);
        return cachedB64;
      };

      const lanDelivered: string[] = [];
      if (preferredMode !== 'CLOUD_ONLY' && lanAuthSecret && zoneLanPeers.length > 0) {
        if (isWebSimulator()) {
          try {
            const b64 = await getBase64Once();
            await yieldToUi();
            predecodedBytes = base64ToUint8Array(b64);
          } catch {
            // M6: File vừa bị người dùng xóa/đổi tên trong lúc sync nền -> bỏ qua an toàn
            tracker.completeTask(upKey, 'UPLOADING', loc.relativePath, 'Bỏ qua file vừa thay đổi', 0);
            return;
          }
        }
        for (const peer of zoneLanPeers) {
          const lanUpMsg = `⚡ Đang gửi qua LAN tới ${peer.deviceName}...`;
          tracker.resetTransfer(upKey);
          tracker.startTransfer(upKey, 'UPLOADING', loc.relativePath, expectedBytes, lanUpMsg, 'LAN');
          try {
            const res = await uploadBase64ToLanPeer({
              endpoint: peer.endpoint,
              lanAuthSecret,
              zoneId: activeZoneId,
              relativePath: loc.relativePath,
              fileUri,
              predecodedBytes,
              sha256: loc.sha256,
              baseSha256: baseSha256ForPeer,
              modifiedAt: loc.modifiedAt,
              updatedBy: state.deviceName,
              expectedFileBytes: expectedBytes,
              onProgress: (loaded, total) => {
                tracker.updateTransfer(
                  upKey,
                  'UPLOADING',
                  loc.relativePath,
                  loaded,
                  total > 0 ? total : expectedBytes,
                  lanUpMsg,
                  'LAN',
                );
              },
            });
            if (res.ok) {
              lanDelivered.push(peer.deviceName);
              knownDevicesSet.add(peer.deviceName);
            }
          } catch {
            // Peer mất kết nối -> rơi về Google Drive ở chế độ AUTO
          }
        }
      }

      const allOtherMembersGotViaLan =
        lanDelivered.length > 0 && otherMembers.every((m) => lanDelivered.includes(m));

      if (preferredMode === 'LAN_ONLY' || allOtherMembersGotViaLan) {
        const alreadyIndexedSame =
          prevRemote &&
          prevRemote.status === 'ACTIVE' &&
          prevRemote.sha256 === loc.sha256 &&
          prevRemote.driveFileId === '-';
        finalMap.set(loc.relativePath, {
          ...loc,
          updatedBy: state.deviceName,
          driveFileId: '-',
          syncedDevices: Array.from(new Set([state.deviceName, ...lanDelivered])),
          requestUpload: false,
        });
        if (lanDelivered.length > 0 || !alreadyIndexedSame) {
          uploadedCount += 1;
        }
        if (lanDelivered.length > 0) {
          lanFilesCount += 1;
        }
        tracker.resetTransfer(upKey);
        tracker.completeTask(
          upKey,
          'UPLOADING',
          loc.relativePath,
          lanDelivered.length > 0
            ? `⚡ Đã gửi qua LAN tới ${lanDelivered.join(', ')}`
            : 'Chờ máy cùng mạng LAN',
          lanDelivered.length > 0 ? expectedBytes : 0,
          'LAN',
        );
        return;
      }

      const upMessage = '☁️ Đang đẩy lên Google Drive...';
      tracker.resetTransfer(upKey);
      tracker.startTransfer(upKey, 'UPLOADING', loc.relativePath, expectedBytes, upMessage, 'CLOUD');
      try {
        const b64 = await getBase64Once();
        const driveId = await uploadTextOrBase64ToDrive(
          token,
          loc.relativePath.replace(/\//g, '__'),
          'application/octet-stream',
          b64,
          true,
          targetZoneFolderId,
          prevRemote?.driveFileId !== '-' ? prevRemote?.driveFileId : undefined,
          (loaded, total) => {
            tracker.updateTransfer(
              upKey,
              'UPLOADING',
              loc.relativePath,
              loaded,
              total > 0 ? total : expectedBytes,
              upMessage,
              'CLOUD',
            );
          },
          expectedBytes,
        );
        finalMap.set(loc.relativePath, {
          ...loc,
          updatedBy: state.deviceName,
          driveFileId: driveId,
          syncedDevices: Array.from(new Set([state.deviceName, ...lanDelivered])),
          requestUpload: false,
        });
        uploadedCount += 1;
        cloudFilesCount += 1;
        if (lanDelivered.length > 0) {
          lanFilesCount += 1;
        }
        tracker.completeTask(upKey, 'UPLOADING', loc.relativePath, upMessage, expectedBytes, 'CLOUD');
      } catch {
        // M6: Bỏ qua file lỗi đọc/upload để chu kỳ không gãy, lượt sync bù sẽ xử lý
        tracker.completeTask(upKey, 'UPLOADING', loc.relativePath, 'Lỗi đẩy file, thử lại sau', 0, 'CLOUD');
      }
    });

    // Fulfill relay re-upload requests if Android holds the file locally
    for (const candidate of reuploadCandidates) {
      const entry = finalMap.get(candidate.relativePath);
      if (
        entry &&
        entry.status === 'ACTIVE' &&
        (!entry.driveFileId || entry.driveFileId === '-') &&
        entry.requestUpload
      ) {
        const localMatch = localActiveMap.get(entry.relativePath);
        const fileUri = uriMap.get(entry.relativePath);
        if (localMatch && localMatch.sha256 === entry.sha256 && fileUri) {
          const reKey = `reup:${entry.relativePath}`;
          const expectedBytes = entry.size ?? 0;
          let cachedB64: string | null = null;
          let predecodedBytes: Uint8Array<ArrayBuffer> | undefined;
          const getReupB64 = async () => {
            if (cachedB64 !== null) return cachedB64;
            cachedB64 = await readPlatformFileBase64(syncDirectoryUri, fileUri, entry.relativePath);
            return cachedB64;
          };

          const lanDelivered: string[] = [];
          const existingSynced = new Set(entry.syncedDevices ?? []);
          if (preferredMode !== 'CLOUD_ONLY' && lanAuthSecret && zoneLanPeers.length > 0) {
            if (isWebSimulator()) {
              try {
                predecodedBytes = base64ToUint8Array(await getReupB64());
              } catch {
                continue;
              }
            }
            for (const peer of zoneLanPeers) {
              if (existingSynced.has(peer.deviceName)) continue;
              const lanReMsg = `⚡ Đang cấp lại qua LAN cho ${peer.deviceName}...`;
              tracker.resetTransfer(reKey);
              tracker.startTransfer(reKey, 'UPLOADING', entry.relativePath, expectedBytes, lanReMsg, 'LAN');
              try {
                const res = await uploadBase64ToLanPeer({
                  endpoint: peer.endpoint,
                  lanAuthSecret,
                  zoneId: activeZoneId,
                  relativePath: entry.relativePath,
                  fileUri,
                  predecodedBytes,
                  sha256: entry.sha256,
                  baseSha256: entry.sha256,
                  modifiedAt: entry.modifiedAt,
                  updatedBy: state.deviceName,
                  expectedFileBytes: expectedBytes,
                  onProgress: (loaded, total) => {
                    tracker.updateTransfer(
                      reKey,
                      'UPLOADING',
                      entry.relativePath,
                      loaded,
                      total > 0 ? total : expectedBytes,
                      lanReMsg,
                      'LAN',
                    );
                  },
                });
                if (res.ok) {
                  lanDelivered.push(peer.deviceName);
                  knownDevicesSet.add(peer.deviceName);
                }
              } catch {
                // Fallback sang Drive
              }
            }
          }

          const mergedAfterLan = Array.from(
            new Set([...(entry.syncedDevices ?? []), state.deviceName, ...lanDelivered]),
          );
          const allKnownNowSynced = [...knownDevicesSet].every((d) => mergedAfterLan.includes(d));

          if (allKnownNowSynced || preferredMode === 'LAN_ONLY') {
            finalMap.set(entry.relativePath, {
              ...entry,
              driveFileId: '-',
              syncedDevices: mergedAfterLan,
              requestUpload: allKnownNowSynced ? false : entry.requestUpload,
            });
            // C2: Chỉ tăng uploadedCount khi thực sự có peer nhận qua LAN
            if (lanDelivered.length > 0) {
              uploadedCount += 1;
              lanFilesCount += 1;
            }
            tracker.resetTransfer(reKey);
            tracker.completeTask(
              reKey,
              'UPLOADING',
              entry.relativePath,
              lanDelivered.length > 0 ? '⚡ Đã cấp lại qua LAN' : 'Chờ máy cùng mạng LAN',
              lanDelivered.length > 0 ? expectedBytes : 0,
              'LAN',
            );
            continue;
          }

          const reMsg = '☁️ Đang đẩy tạm lại cho thiết bị mới...';
          tracker.resetTransfer(reKey);
          tracker.startTransfer(reKey, 'UPLOADING', entry.relativePath, expectedBytes, reMsg, 'CLOUD');
          try {
            const b64 = await getReupB64();
            const driveId = await uploadTextOrBase64ToDrive(
              token,
              entry.relativePath.replace(/\//g, '__'),
              'application/octet-stream',
              b64,
              true,
              targetZoneFolderId,
              undefined,
              (loaded, total) => {
                tracker.updateTransfer(
                  reKey,
                  'UPLOADING',
                  entry.relativePath,
                  loaded,
                  total > 0 ? total : expectedBytes,
                  reMsg,
                  'CLOUD',
                );
              },
              expectedBytes,
            );
            finalMap.set(entry.relativePath, {
              ...entry,
              driveFileId: driveId,
              syncedDevices: mergedAfterLan,
              requestUpload: false,
            });
            uploadedCount += 1;
            cloudFilesCount += 1;
            tracker.completeTask(reKey, 'UPLOADING', entry.relativePath, reMsg, expectedBytes, 'CLOUD');
          } catch {
            tracker.completeTask(reKey, 'UPLOADING', entry.relativePath, 'Lỗi cấp lại file', 0, 'CLOUD');
          }
        }
      }
    }

    // Handle conflicts safely (.conflict-<device>)
    for (const conf of diff.conflicts) {
      conflictsCount += 1;
      const fileUri = uriMap.get(conf.relativePath);
      if (fileUri) {
        const b64 = await readPlatformFileBase64(syncDirectoryUri, fileUri, conf.relativePath);
        const backupName = `${conf.relativePath}.conflict-${state.deviceName}`;
        await writePlatformFile(syncDirectoryUri, uriMap, backupName, b64, true);
      }
      tracker.completeTask(
        `conflict:${conf.relativePath}`,
        'UPLOADING',
        conf.relativePath,
        'Đang lưu bản sao xung đột...',
        0,
      );
    }

    // Propagate local deletions
    for (const locDel of diff.toMarkDeletedRemotely) {
      const prevRemote = finalMap.get(locDel.relativePath);
      if (prevRemote?.driveFileId && prevRemote.driveFileId !== '-') {
        await fetch(`${DRIVE_FILES_API}/${prevRemote.driveFileId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => undefined);
      }
      finalMap.set(locDel.relativePath, {
        ...locDel,
        status: 'DELETED',
        sha256: '-',
        size: 0,
        driveFileId: '-',
        syncedDevices: [state.deviceName],
        requestUpload: false,
        updatedBy: state.deviceName,
      });
      markedDeletedRemotelyCount += 1;
      tracker.completeTask(
        `del-remote:${locDel.relativePath}`,
        'DELETING',
        locDel.relativePath,
        'Đang đánh dấu xóa trên Cloud...',
        0,
      );
    }

    const latestKnownDevices = [...knownDevicesSet].sort((a, b) => a.localeCompare(b));

    // Ephemeral Relay Auto-Purge & DELETED Tombstone Cleanup once all knownDevices (>= 2) have synced
    if (latestKnownDevices.length >= 2) {
      for (const entry of [...finalMap.values()]) {
        const syncedList = entry.syncedDevices ?? [entry.updatedBy];
        const allKnownSynced = latestKnownDevices.every((dev) => syncedList.includes(dev));
        if (!allKnownSynced) {
          continue;
        }

        if (entry.status === 'DELETED') {
          finalMap.delete(entry.relativePath);
          relayPurgedCount += 1;
          continue;
        }

        if (
          entry.status === 'ACTIVE' &&
          entry.driveFileId &&
          entry.driveFileId !== '-' &&
          !entry.requestUpload
        ) {
          await fetch(`${DRIVE_FILES_API}/${entry.driveFileId}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          }).catch(() => undefined);
          finalMap.set(entry.relativePath, {
            ...entry,
            driveFileId: '-',
            syncedDevices: syncedList,
            requestUpload: false,
          });
          relayPurgedCount += 1;
        }
      }
    }

    tracker.emitFinalizing('Đang hoàn tất đồng bộ...');
    const pushed =
      uploadedCount > 0 ||
      markedDeletedRemotelyCount > 0 ||
      conflictsCount > 0 ||
      requestedReuploadCount > 0;
    const shouldWriteRemote =
      pushed ||
      downloadedCount > 0 ||
      deletedLocallyCount > 0 ||
      syncedDevicesAckChanged ||
      relayPurgedCount > 0 ||
      newDeviceJoined ||
      (!listFileId && finalMap.size > 0);
    const nowIso = new Date().toISOString();
    const nextRev = pushed ? remoteDoc.revision + 1 : remoteDoc.revision;

    const finalDoc: ListFileDocument = {
      lastUpdatedAt: pushed || relayPurgedCount > 0 ? nowIso : remoteDoc.lastUpdatedAt,
      updatedByDevice: pushed ? state.deviceName : remoteDoc.updatedByDevice,
      revision: nextRev,
      knownDevices: latestKnownDevices,
      entries: [...finalMap.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
    };

    const serializedMd = serializeListFile(finalDoc);

    if (shouldWriteRemote) {
      listFileId = await uploadTextOrBase64ToDrive(
        token,
        LIST_FILE_NAME,
        'text/markdown',
        serializedMd,
        false,
        targetZoneFolderId,
        listFileId ?? undefined,
      );
    }

    const hasOutbound =
      uploadedCount > 0 || markedDeletedRemotelyCount > 0 || conflictsCount > 0;
    const hasInbound = downloadedCount > 0 || deletedLocallyCount > 0;

    if (
      (hasOutbound || hasInbound) &&
      state.telegramBot.enabled &&
      state.telegramBot.botToken &&
      state.telegramBot.chatId
    ) {
      const zoneLabel = activeZoneObj?.zoneName || activeZoneId;
      const lines: string[] = [
        hasOutbound
          ? `🔄 [FolderSync Rev #${nextRev} | By: ${state.deviceName}]`
          : `📥 [FolderSync Synced #${nextRev} | On: ${state.deviceName}]`,
        `🌐 Vùng đồng bộ: ${zoneLabel}`,
      ];
      if (uploadedCount > 0) {
        lines.push(`✅ Đã đẩy lên: ${uploadedCount} file`);
      }
      if (downloadedCount > 0) {
        lines.push(`📥 Đã tải về điện thoại: ${downloadedCount} file`);
      }
      if (markedDeletedRemotelyCount > 0) {
        lines.push(`🗑️ Đã xóa: ${markedDeletedRemotelyCount} file`);
      }
      if (deletedLocallyCount > 0) {
        lines.push(`🧹 Đã dọn file bị xóa từ xa: ${deletedLocallyCount} file`);
      }
      if (conflictsCount > 0) {
        lines.push(`⚠️ Xung đột (đã tách bản sao): ${conflictsCount} file`);
      }
      if (hasOutbound) {
        lines.push(`📱 Các thiết bị khác có thể kiểm tra list-file.md để đồng bộ ngay!`);
      }

      try {
        const teleRes = await fetch(
          `https://api.telegram.org/bot${state.telegramBot.botToken}/sendMessage`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              chat_id: state.telegramBot.chatId,
              text: lines.join('\n'),
            }),
          },
        );
        if (!teleRes.ok) {
          console.warn('[FolderSync][Telegram] Gửi thông báo thất bại:', await teleRes.text());
        }
      } catch (teleErr) {
        console.warn('[FolderSync][Telegram] Lỗi kết nối Telegram:', teleErr);
      }
    }

    const freeBeforeListWrite = await getPlatformFreeDiskBytes(syncDirectoryUri);
    if (freeBeforeListWrite === null || freeBeforeListWrite >= DISK_MIN_METADATA_BYTES) {
      try {
        await writePlatformFile(syncDirectoryUri, uriMap, LIST_FILE_NAME, serializedMd, false);
      } catch (writeErr) {
        if (!isDiskSpaceError(writeErr)) {
          throw writeErr;
        }
      }
    }

    let lowDiskAlert: ZoneSafetyAlert | null = null;
    if (diskFullDetected) {
      const detected: {
        availableBytes: number;
        requiredBytes: number;
        blockedPaths: string[];
      } = diskFullDetected;
      const zoneName = activeZoneObj?.zoneName || activeZoneId;
      lowDiskAlert = {
        zoneId: activeZoneId,
        zoneName,
        localFolderPath: syncDirectoryUri,
        kind: 'LOW_DISK_SPACE',
        detectedAt: new Date().toISOString(),
        message: buildZoneSafetyAlertMessage(
          'LOW_DISK_SPACE',
          zoneName,
          baselineKeys.length,
          0,
          0,
          {
            availableBytes: detected.availableBytes,
            requiredBytes: detected.requiredBytes,
            blockedPaths: detected.blockedPaths,
          },
        ),
        baselineCount: baselineKeys.length,
        missingCount: 0,
        addedCount: 0,
        sampleMissingPaths: [],
        sampleAddedPaths: [],
        availableBytes: detected.availableBytes,
        requiredBytes: detected.requiredBytes,
        blockedPaths: detected.blockedPaths,
      };

      if (
        !hadLowDiskBefore &&
        state.telegramBot.enabled &&
        state.telegramBot.botToken &&
        state.telegramBot.chatId
      ) {
        const preview = detected.blockedPaths.slice(0, 3).join(', ');
        const extra =
          detected.blockedPaths.length > 3 ? ` (+${detected.blockedPaths.length - 3} file khác)` : '';
        const text = [
          `💾 [FolderSync Cảnh Báo Đầy Bộ Nhớ]`,
          `📱 Thiết bị: ${state.deviceName}`,
          `🌐 Vùng đồng bộ: ${zoneName}`,
          `📉 Còn trống: ${formatDiskBytes(detected.availableBytes)} · Cần tối thiểu: ${formatDiskBytes(detected.requiredBytes)}`,
          detected.blockedPaths.length > 0 ? `⏸️ Đang hoãn tải: ${preview}${extra}` : '',
          `ℹ️ Chỉ tạm dừng tải về trên ${state.deviceName}; các máy khác vẫn đồng bộ bình thường.`,
        ]
          .filter(Boolean)
          .join('\n');
        await fetch(`https://api.telegram.org/bot${state.telegramBot.botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: state.telegramBot.chatId,
            text,
          }),
        }).catch(() => undefined);
      }
    }

    const nextBaseline: Record<string, string> = {};
    for (const e of finalDoc.entries) {
      const hasFileLocally = !e.syncedDevices || e.syncedDevices.includes(state.deviceName);
      if (e.status === 'ACTIVE' && e.sha256 !== '-' && hasFileLocally) {
        nextBaseline[e.relativePath] = e.sha256;
      }
    }

    // Cập nhật ngược memberDevices & listFileDriveId lên zones-registry.json nếu vùng này có thành viên mới
    if (remoteRegistryDoc) {
      const zIdx = remoteRegistryDoc.zones.findIndex((z) => z.zoneId === activeZoneId);
      if (zIdx >= 0) {
        const remoteMembersSorted = [...(remoteRegistryDoc.zones[zIdx].memberDevices ?? [])]
          .sort()
          .join(',');
        const localMembersSorted = [...latestKnownDevices].sort().join(',');
        if (
          remoteMembersSorted !== localMembersSorted ||
          remoteRegistryDoc.zones[zIdx].listFileDriveId !== listFileId
        ) {
          remoteRegistryDoc.zones[zIdx].memberDevices = latestKnownDevices;
          remoteRegistryDoc.zones[zIdx].listFileDriveId = listFileId;
          remoteRegistryDoc.updatedAt = nowIso;
          await uploadTextOrBase64ToDrive(
            token,
            ZONES_REGISTRY_FILE_NAME,
            'application/json',
            serializeZonesRegistry(remoteRegistryDoc),
            false,
            rootFolderId,
            remoteRegistryFileId ?? undefined,
          ).catch(() => undefined);
        }
      }
    }

    const transportUsed: ActiveTransferTransport =
      lanFilesCount > 0 && cloudFilesCount > 0
        ? 'MIXED'
        : lanFilesCount > 0
          ? 'LAN'
          : cloudFilesCount > 0
            ? 'CLOUD'
            : probedTransport;

    const finalTransferStatus: TransferRuntimeStatus = {
      preferredMode,
      activeTransport: transportUsed,
      localEndpoints: [],
      reachablePeers: allReachableLanPeers,
      lastCheckedAt: nowIso,
      lastMessage: transferMessage,
    };

    await patchMobileConfig((latest) => {
      const regZoneMap = new Map((remoteRegistryDoc?.zones ?? []).map((rz) => [rz.zoneId, rz]));
      const mergedMap = new Map<string, LocalZoneBinding>();
      for (const z of latest.zones ?? []) {
        const rz = regZoneMap.get(z.zoneId);
        if (z.zoneId === activeZoneId) {
          mergedMap.set(z.zoneId, {
            ...z,
            zoneName: rz?.zoneName || z.zoneName,
            description: rz?.description ?? z.description,
            driveFolderId: targetZoneFolderId,
            listFileDriveId: listFileId,
            lastSyncedRevision: nextRev,
            lastSyncedAt: nowIso,
            memberDevices: latestKnownDevices,
            deleteVotes: rz?.deleteVotes ?? z.deleteVotes ?? [],
          });
        } else if (rz) {
          mergedMap.set(z.zoneId, {
            ...z,
            zoneName: rz.zoneName || z.zoneName,
            description: rz.description ?? z.description,
            driveFolderId: rz.driveFolderId || z.driveFolderId,
            listFileDriveId: rz.listFileDriveId ?? z.listFileDriveId,
            memberDevices: rz.memberDevices,
            deleteVotes: rz.deleteVotes ?? [],
          });
        } else {
          mergedMap.set(z.zoneId, z);
        }
      }
      for (const rz of remoteRegistryDoc?.zones ?? []) {
        if (!mergedMap.has(rz.zoneId)) {
          mergedMap.set(rz.zoneId, {
            zoneId: rz.zoneId,
            zoneName: rz.zoneName,
            description: rz.description,
            joined: false,
            localFolderPath: null,
            driveFolderId: rz.driveFolderId,
            listFileDriveId: rz.listFileDriveId,
            lastSyncedRevision: 0,
            lastSyncedAt: null,
            memberDevices: rz.memberDevices,
            deleteVotes: rz.deleteVotes ?? [],
          });
        }
      }

      const isStillActiveZone = latest.activeZoneId === activeZoneId;
      const nextSafetyAlerts = { ...(latest.safetyAlerts ?? {}) };
      if (lowDiskAlert) {
        nextSafetyAlerts[activeZoneId] = lowDiskAlert;
      } else {
        delete nextSafetyAlerts[activeZoneId];
      }

      return {
        ...latest,
        lanAuthSecret: lanAuthSecret ?? latest.lanAuthSecret ?? null,
        lastTransferStatus: finalTransferStatus,
        lastSyncedRevision: isStillActiveZone ? nextRev : latest.lastSyncedRevision,
        lastSyncedAt: isStillActiveZone ? nowIso : latest.lastSyncedAt,
        baselineHashes: isStillActiveZone ? nextBaseline : latest.baselineHashes,
        zoneBaselines: {
          ...(latest.zoneBaselines ?? {}),
          [activeZoneId]: nextBaseline,
        },
        localFileStatCache: {
          ...(latest.localFileStatCache ?? {}),
          [activeZoneId]: nextStatCache,
        },
        zones: [...mergedMap.values()],
        safetyAlerts: nextSafetyAlerts,
        googleAuth: {
          ...latest.googleAuth,
          driveRootFolderId: rootFolderId,
          listFileDriveId:
            activeZoneId === DEFAULT_ZONE_ID ? listFileId : latest.googleAuth.listFileDriveId,
        },
      };
    });

    return {
      zoneId: activeZoneId,
      summary: {
        reason,
        uploadedCount,
        downloadedCount,
        deletedLocallyCount,
        markedDeletedRemotelyCount,
        conflictsCount,
        revision: nextRev,
        completedAt: nowIso,
        lanFilesCount,
        cloudFilesCount,
        transportUsed,
      },
      document: finalDoc,
      uriMap,
      pausedAlert: lowDiskAlert,
      transferStatus: finalTransferStatus,
    };
  } finally {
    report(null);
  }
}
