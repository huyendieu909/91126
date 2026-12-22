/**
 * Engine đồng bộ 2 chiều phía Android cho FolderSync Mobile (`list-file.md` + Google Drive + LAN Direct + Telegram):
 * - Quét nhanh (`readAndroidLocalListFast`) để mở/chuyển vùng tức thì và quét đầy đủ có `localFileStatCache` khi đồng bộ.
 * - Thực thi chu kỳ đồng bộ 2 chiều: xóa trước tải sau, bảo vệ đầy bộ nhớ (`LOW_DISK_SPACE`), LAN Direct & fallback Drive,
 *   xử lý `@NEED_UPLOAD`, `.conflict-<device>`, Ephemeral Relay Auto-Purge & Tombstone GC.
 */
import {
  DEFAULT_ZONE_ID,
  DEFAULT_ZONE_NAME,
  DISK_MIN_METADATA_BYTES,
  LIST_FILE_NAME,
  SyncProgressTracker,
  buildZoneSafetyAlertMessage,
  calculateRequiredDownloadBytes,
  diffListFiles,
  evaluateMassDeleteGuard,
  formatLowDiskTelegramAlert,
  isDiskSpaceError,
  mergeRemoteZonesIntoLocal,
  orderLanPeersForFile,
  parseListFile,
  planEphemeralRelayCleanup,
  reconcileLocalDeviceAcks,
  runWithConcurrency,
  serializeListFile,
  type ActiveTransferTransport,
  type FileIndexEntry,
  type ListFileDocument,
  type ReachableLanPeer,
  type SyncProgress,
  type SyncProgressPhase,
  type SyncRunSummary,
  type TransferRuntimeStatus,
  type ZoneSafetyAlert,
  type ZoneSafetyResolutionAction,
  type ZonesRegistryDocument,
} from '@foldersync/shared';
import {
  getValidMobileAccessToken,
  loadMobileConfig,
  patchMobileConfig,
  type MobileAppState,
} from '../storage/mobile-config';
import {
  MissingLocalFolderError,
  computeSha256HexFromBase64,
  deletePlatformFile,
  downloadFromLanPeerAsBase64,
  downloadUrlAsBase64,
  getBase64ByteLength,
  getPlatformFreeDiskBytes,
  probeMobileLanPeers,
  readPlatformFileBase64,
  scanPlatformDirectoryFast,
  uploadFileToLanPeer,
  writePlatformFile,
  yieldToUi,
} from '../storage/platform-fs';
import {
  DRIVE_FILES_API,
  driveDeleteFile,
  driveDownloadText,
  driveSearchFirstId,
  ensureDriveWorkspace,
  ensureZoneDriveFolder,
  readDriveZonesRegistry,
  sendMobileTelegramMessage,
  updateDriveZonesRegistry,
  uploadTextOrBase64ToDrive,
} from './mobile-drive-api';
import {
  activateAndroidZone,
  buildSuggestedSubfolderName,
  discoverAndroidZones,
  joinOrCreateAndroidZone,
  leaveAndroidZone,
  pickAndSwitchAndroidSyncFolder,
  pickSafFolderWithInspection,
  probeAndroidLanPeers,
  removeAndroidZoneDevices,
  renameAndroidZone,
  resolveAndroidZoneSafetyAlert as resolveSafetyAlertCore,
  voteDeleteAndroidZone,
  type MobileExistingFolderStrategy,
} from './mobile-zones-service';

export {
  activateAndroidZone,
  buildSuggestedSubfolderName,
  discoverAndroidZones,
  joinOrCreateAndroidZone,
  leaveAndroidZone,
  pickAndSwitchAndroidSyncFolder,
  pickSafFolderWithInspection,
  probeAndroidLanPeers,
  removeAndroidZoneDevices,
  renameAndroidZone,
  voteDeleteAndroidZone,
  type MobileExistingFolderStrategy,
};

function makeProgress(
  phase: SyncProgressPhase,
  current: number,
  total: number,
  currentPath: string | null,
  message: string,
): SyncProgress {
  const percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
  return {
    phase,
    current,
    total,
    currentPath,
    message,
    percent,
    overallCurrent: current,
    overallTotal: total,
    overallPercent: percent,
  };
}

/** Quét thư mục SAF và tính SHA-256 có sử dụng `localFileStatCache` (giữ `prev` nếu SAF lỗi đọc tạm thời). */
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
      // Bỏ qua lỗi parse list-file.md cục bộ
    }
  }

  const prevMap = new Map<string, FileIndexEntry>(
    existingDoc.entries.map((e) => [e.relativePath, e]),
  );
  const hashedEntries = new Array<FileIndexEntry | null>(fileMetaList.length);
  const statCache = options?.statCache ?? {};
  const nextStatCache: Record<string, { size: number; modifiedAt: string; sha256: string }> = {};

  await runWithConcurrency(
    fileMetaList.map((meta, idx) => ({ meta, idx })),
    2,
    async ({ meta, idx }) => {
      const prev = prevMap.get(meta.relPath);
      const cachedStat = statCache[meta.relPath];
      const mtimeMatch = (a?: string, b?: string) =>
        Boolean(a && b) && Math.abs(Date.parse(a!) - Date.parse(b!)) <= 2000;

      if (
        cachedStat &&
        typeof meta.size === 'number' &&
        meta.size === cachedStat.size &&
        mtimeMatch(meta.modifiedAt, cachedStat.modifiedAt)
      ) {
        nextStatCache[meta.relPath] = cachedStat;
        hashedEntries[idx] =
          prev && prev.status === 'ACTIVE' && prev.sha256 === cachedStat.sha256
            ? prev
            : {
                relativePath: meta.relPath,
                sha256: cachedStat.sha256,
                size: cachedStat.size,
                modifiedAt: prev?.modifiedAt ?? cachedStat.modifiedAt,
                status: 'ACTIVE',
                updatedBy: prev?.updatedBy ?? deviceName,
                driveFileId: prev?.driveFileId ?? '-',
                syncedDevices: prev?.syncedDevices ?? [deviceName],
              };
        return;
      }

      if (
        prev &&
        prev.status === 'ACTIVE' &&
        prev.sha256 !== '-' &&
        typeof meta.size === 'number' &&
        meta.size === prev.size &&
        mtimeMatch(meta.modifiedAt, prev.modifiedAt)
      ) {
        hashedEntries[idx] = prev;
        if (meta.modifiedAt) {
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
        if (prev && prev.status === 'ACTIVE') hashedEntries[idx] = prev;
        return;
      }

      await yieldToUi();
      let base64Content: string;
      try {
        base64Content = await readPlatformFileBase64(directoryUri, fileUri, meta.relPath);
      } catch {
        // C3: Giữ nguyên entry cũ nếu lỗi đọc SAF tạm thời
        if (prev && prev.status === 'ACTIVE') hashedEntries[idx] = prev;
        return;
      }

      const exactSize = getBase64ByteLength(base64Content);
      await yieldToUi();
      const sha256 = await computeSha256HexFromBase64(base64Content);
      await yieldToUi();

      if (meta.modifiedAt) {
        nextStatCache[meta.relPath] = { size: exactSize, modifiedAt: meta.modifiedAt, sha256 };
      }

      hashedEntries[idx] =
        prev && prev.status === 'ACTIVE' && prev.sha256 === sha256
          ? { ...prev, size: exactSize, modifiedAt: meta.modifiedAt ?? prev.modifiedAt }
          : {
              relativePath: meta.relPath,
              sha256,
              size: exactSize,
              modifiedAt: meta.modifiedAt ?? new Date().toISOString(),
              status: 'ACTIVE',
              updatedBy: deviceName,
              driveFileId: '-',
              syncedDevices: [deviceName],
            };
    },
  );

  const seen = new Set<string>();
  const nextEntries: FileIndexEntry[] = [];
  for (let i = 0; i < fileMetaList.length; i++) {
    const entry = hashedEntries[i];
    if (!entry) continue;
    seen.add(fileMetaList[i].relPath);
    nextEntries.push(entry);
  }

  const nowIso = new Date().toISOString();
  for (const [relPath, prev] of prevMap.entries()) {
    if (seen.has(relPath)) continue;
    if (prev.status === 'ACTIVE') {
      if (prev.syncedDevices && !prev.syncedDevices.includes(deviceName)) continue;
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

/** Đọc nhanh danh sách file cục bộ và `list-file.md` để hiển thị UI / chuyển vùng mượt. */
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
      // Bỏ qua lỗi parse
    }
  }

  const prevMap = new Map<string, FileIndexEntry>(
    existingDoc.entries.map((e) => [e.relativePath, e]),
  );
  const nextEntries: FileIndexEntry[] = fileMetaList.map((meta) => {
    const prev = prevMap.get(meta.relPath);
    return prev && prev.status === 'ACTIVE'
      ? prev
      : {
          relativePath: meta.relPath,
          sha256: '-',
          size: meta.size ?? 0,
          modifiedAt: meta.modifiedAt ?? nowIso,
          status: 'ACTIVE',
          updatedBy: deviceName,
          driveFileId: '-',
          syncedDevices: [deviceName],
        };
  });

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

/** Gửi một file tới các peer LAN trong vùng và trả về danh sách thiết bị đã nhận thành công. */
async function deliverFileToLanPeers(params: {
  peers: ReachableLanPeer[];
  lanAuthSecret: string | null;
  preferredMode: MobileAppState['transferMode'];
  zoneId: string;
  entry: Pick<FileIndexEntry, 'relativePath' | 'sha256' | 'modifiedAt' | 'size'>;
  fileUri: string;
  baseSha256: string;
  deviceName: string;
  skipDevices?: Set<string>;
  tracker: SyncProgressTracker;
  taskKey: string;
  msgPrefix: string;
}): Promise<string[]> {
  const delivered: string[] = [];
  if (params.preferredMode === 'CLOUD_ONLY' || !params.lanAuthSecret || params.peers.length === 0) {
    return delivered;
  }
  const expectedBytes = params.entry.size ?? 0;
  for (const peer of params.peers) {
    if (params.skipDevices?.has(peer.deviceName)) continue;
    const msg = `⚡ ${params.msgPrefix} ${peer.deviceName}...`;
    params.tracker.resetTransfer(params.taskKey);
    params.tracker.startTransfer(
      params.taskKey,
      'UPLOADING',
      params.entry.relativePath,
      expectedBytes,
      msg,
      'LAN',
    );
    try {
      const res = await uploadFileToLanPeer({
        endpoint: peer.endpoint,
        lanAuthSecret: params.lanAuthSecret,
        zoneId: params.zoneId,
        relativePath: params.entry.relativePath,
        fileUri: params.fileUri,
        sha256: params.entry.sha256,
        baseSha256: params.baseSha256,
        modifiedAt: params.entry.modifiedAt,
        updatedBy: params.deviceName,
        expectedFileBytes: expectedBytes,
        onProgress: (loaded, total) => {
          params.tracker.updateTransfer(
            params.taskKey,
            'UPLOADING',
            params.entry.relativePath,
            loaded,
            total > 0 ? total : expectedBytes,
            msg,
            'LAN',
          );
        },
      });
      if (res.ok) delivered.push(peer.deviceName);
    } catch {
      // Peer lỗi/rớt mạng -> chuyển sang peer tiếp theo hoặc rơi về Drive
    }
  }
  return delivered;
}

/** Xử lý hành động Safety Guard bằng cách truyền trực tiếp `runAndroidSyncNow` vào core handler. */
export function resolveAndroidZoneSafetyAlert(
  zoneId: string,
  action: ZoneSafetyResolutionAction,
  onProgress?: (progress: SyncProgress | null) => void,
) {
  return resolveSafetyAlertCore(zoneId, action, runAndroidSyncNow, onProgress);
}

let syncInFlight = false;

/** Kiểm tra hiện có chu kỳ đồng bộ Android nào đang chạy hay không. */
export function isAndroidSyncRunning(): boolean {
  return syncInFlight;
}

/** Chạy 1 chu kỳ đồng bộ 2 chiều đầy đủ trên Android cho vùng đang chọn. */
export async function runAndroidSyncNow(
  reason = 'MANUAL',
  onProgress?: (progress: SyncProgress | null) => void,
  options?: { bypassMassDeleteGuard?: boolean; targetZoneId?: string },
): Promise<{
  zoneId: string;
  summary: SyncRunSummary;
  document: ListFileDocument;
  uriMap: Map<string, string>;
  pausedAlert?: ZoneSafetyAlert | null;
  transferStatus?: TransferRuntimeStatus;
}> {
  const report = (progress: SyncProgress | null) => onProgress?.(progress);
  syncInFlight = true;

  try {
    report(makeProgress('PREPARING', 0, 0, null, 'Đang chuẩn bị đồng bộ...'));
    const initialState = await loadMobileConfig();
    const requestedZoneId = options?.targetZoneId;
    const requestedZone = requestedZoneId
      ? (initialState.zones ?? []).find((z) => z.zoneId === requestedZoneId && z.joined)
      : null;
    if (requestedZoneId && (!requestedZone || !requestedZone.localFolderPath)) {
      throw new Error(`Vùng "${requestedZoneId}" chưa sẵn sàng thư mục cục bộ để đồng bộ.`);
    }

    const syncDirectoryUri = requestedZone?.localFolderPath ?? initialState.syncDirectoryUri;
    if (!syncDirectoryUri) {
      throw new Error('Chưa chọn thư mục đồng bộ trên điện thoại.');
    }

    const activeZoneId = requestedZone?.zoneId ?? (initialState.activeZoneId || DEFAULT_ZONE_ID);
    const initialZoneObj = requestedZone ?? (initialState.zones ?? []).find((z) => z.zoneId === activeZoneId);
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
        await patchMobileConfig((latest) => ({
          ...latest,
          safetyAlerts: { ...(latest.safetyAlerts ?? {}), [activeZoneId]: alert },
        }));
        return {
          zoneId: activeZoneId,
          summary: {
            reason: `${reason}_PAUSED_MISSING_FOLDER`,
            uploadedCount: 0,
            downloadedCount: 0,
            deletedLocallyCount: 0,
            markedDeletedRemotelyCount: 0,
            conflictsCount: 0,
            revision: initialZoneObj?.lastSyncedRevision ?? initialState.lastSyncedRevision ?? 0,
            completedAt: new Date().toISOString(),
          },
          document: {
            lastUpdatedAt: new Date(0).toISOString(),
            updatedByDevice: initialState.deviceName,
            revision: initialZoneObj?.lastSyncedRevision ?? initialState.lastSyncedRevision ?? 0,
            entries: [],
          },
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

    let listFileId =
      (activeZoneId === DEFAULT_ZONE_ID
        ? state.googleAuth.listFileDriveId
        : activeZoneObj?.listFileDriveId) ??
      (await driveSearchFirstId(
        token,
        `name = '${LIST_FILE_NAME}' and '${targetZoneFolderId}' in parents and trashed = false`,
      ));

    let remoteDoc: ListFileDocument = {
      lastUpdatedAt: new Date(0).toISOString(),
      updatedByDevice: 'None',
      revision: 0,
      knownDevices: [],
      entries: [],
    };
    if (listFileId) {
      const dl = await driveDownloadText(token, listFileId);
      if (dl.status === 404) {
        listFileId = null;
      } else if (dl.ok) {
        remoteDoc = parseListFile(dl.text);
      } else {
        throw new Error(`Không thể đọc ${LIST_FILE_NAME} trên Drive (${dl.status}).`);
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

    const localActiveMap = new Map<string, FileIndexEntry>(
      localDoc.entries.filter((e) => e.status === 'ACTIVE').map((e) => [e.relativePath, e]),
    );
    const zoneBaseline = state.zoneBaselines?.[activeZoneId] ?? state.baselineHashes ?? {};
    const diff = diffListFiles(localDoc.entries, remoteDoc, zoneBaseline);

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
        await patchMobileConfig((latest) => ({
          ...latest,
          safetyAlerts: { ...(latest.safetyAlerts ?? {}), [activeZoneId]: alert },
        }));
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
    const { finalEntriesMap: finalMap, syncedDevicesAckChanged } = reconcileLocalDeviceAcks(
      remoteDoc.entries,
      localActiveMap,
      state.deviceName,
    );

    const preferredMode = state.transferMode ?? 'AUTO';
    let lanAuthSecret = state.lanAuthSecret ?? null;
    let allReachableLanPeers: ReachableLanPeer[] = [];
    let remoteRegistryDoc: ZonesRegistryDocument | null = null;
    let remoteRegistryFileId: string | null = null;

    try {
      const regRes = await readDriveZonesRegistry(token, rootFolderId);
      remoteRegistryDoc = regRes.doc;
      remoteRegistryFileId = regRes.fileId;
      lanAuthSecret = regRes.doc.lanAuthSecret ?? lanAuthSecret;
      if (preferredMode !== 'CLOUD_ONLY' && lanAuthSecret) {
        allReachableLanPeers = await probeMobileLanPeers({
          selfDeviceName: state.deviceName,
          peers: regRes.doc.lanPeers ?? [],
          desktopBridgeUrl: state.desktopBridgeUrl,
          lanAuthSecret,
        });
      }
    } catch {
      // Bỏ qua lỗi đọc registry LAN
    }

    const zoneLanPeers = allReachableLanPeers.filter((p) => p.zoneIds.includes(activeZoneId));
    const reuploadCandidates = [...finalMap.values()].filter(
      (entry) =>
        entry.status === 'ACTIVE' &&
        (!entry.driveFileId || entry.driveFileId === '-') &&
        Boolean(entry.requestUpload) &&
        Boolean(localActiveMap.get(entry.relativePath)) &&
        localActiveMap.get(entry.relativePath)!.sha256 === entry.sha256,
    );

    const overallTotal =
      diff.toDownload.length +
      diff.toUpload.length +
      diff.toDeleteLocally.length +
      diff.toMarkDeletedRemotely.length +
      diff.conflicts.length +
      reuploadCandidates.length;

    let overallBytesTotal = 0;
    for (const e of [...diff.toDownload, ...diff.toUpload, ...reuploadCandidates]) {
      overallBytesTotal += e.size ?? 0;
    }
    const tracker = new SyncProgressTracker({
      overallTotal,
      overallBytesTotal,
      onEmit: (p) => report(p),
    });

    let uploadedCount = 0;
    let downloadedCount = 0;
    let deletedLocallyCount = 0;
    let markedDeletedRemotelyCount = 0;
    let conflictsCount = 0;
    let requestedReuploadCount = 0;
    let relayPurgedCount = 0;
    let lanFilesCount = 0;
    let cloudFilesCount = 0;

    // 1. Xóa file cục bộ TRƯỚC để giải phóng dung lượng bộ nhớ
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

    // 2. Tải file mới/cập nhật (ưu tiên LAN Direct, kiểm tra bộ nhớ trống trước khi tải)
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

      const requiredBytes = calculateRequiredDownloadBytes(expectedBytes, { multiplier: 2 });
      const freeBytesBefore = await getPlatformFreeDiskBytes(syncDirectoryUri);
      if (freeBytesBefore !== null && freeBytesBefore < requiredBytes) {
        recordDiskFull(freeBytesBefore, requiredBytes, rem.relativePath);
        tracker.resetTransfer(dlKey);
        tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, 'Tạm dừng tải (đầy bộ nhớ)', 0);
        return;
      }

      if (preferredMode !== 'CLOUD_ONLY' && lanAuthSecret && zoneLanPeers.length > 0) {
        for (const peer of orderLanPeersForFile(zoneLanPeers, rem)) {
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
            tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, lanDlMsg, expectedBytes, 'LAN');
            return;
          } catch (err) {
            if (isDiskSpaceError(err)) {
              const curFree = (await getPlatformFreeDiskBytes(syncDirectoryUri)) ?? 0;
              recordDiskFull(curFree, requiredBytes, rem.relativePath);
              tracker.resetTransfer(dlKey);
              tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, 'Tạm dừng tải (đầy bộ nhớ)', 0, 'LAN');
              return;
            }
          }
        }
      }

      if (preferredMode === 'LAN_ONLY') {
        tracker.resetTransfer(dlKey);
        tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, 'Bỏ qua (Chế độ Chỉ mạng LAN)', 0, 'LAN');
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
        tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, 'Đang gửi yêu cầu cấp lại file...', 0, 'CLOUD');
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
          tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, 'Tạm dừng tải (đầy bộ nhớ)', 0, 'CLOUD');
          return;
        }
        tracker.completeTask(dlKey, 'DOWNLOADING', rem.relativePath, 'Lỗi tải file, thử lại sau', 0, 'CLOUD');
      }
    });

    // 3. Đẩy file mới / đã sửa lên LAN và/hoặc Google Drive
    const knownDevices = [...knownDevicesSet].sort((a, b) => a.localeCompare(b));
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
      const baseSha256 =
        zoneBaseline[loc.relativePath] ||
        (prevRemote && prevRemote.status === 'ACTIVE' && prevRemote.sha256 !== '-'
          ? prevRemote.sha256
          : '');

      const lanDelivered = await deliverFileToLanPeers({
        peers: zoneLanPeers,
        lanAuthSecret,
        preferredMode,
        zoneId: activeZoneId,
        entry: loc,
        fileUri,
        baseSha256,
        deviceName: state.deviceName,
        tracker,
        taskKey: upKey,
        msgPrefix: 'Đang gửi qua LAN tới',
      });
      for (const d of lanDelivered) knownDevicesSet.add(d);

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
        if (lanDelivered.length > 0 || !alreadyIndexedSame) uploadedCount += 1;
        if (lanDelivered.length > 0) lanFilesCount += 1;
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
        const b64 = await readPlatformFileBase64(syncDirectoryUri, fileUri, loc.relativePath);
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
        if (lanDelivered.length > 0) lanFilesCount += 1;
        tracker.completeTask(upKey, 'UPLOADING', loc.relativePath, upMessage, expectedBytes, 'CLOUD');
      } catch {
        tracker.completeTask(upKey, 'UPLOADING', loc.relativePath, 'Lỗi đẩy file, thử lại sau', 0, 'CLOUD');
      }
    });

    // 4. Đáp ứng yêu cầu cấp lại file (@NEED_UPLOAD) cho thiết bị mới tham gia
    for (const candidate of reuploadCandidates) {
      const entry = finalMap.get(candidate.relativePath);
      const fileUri = uriMap.get(candidate.relativePath);
      if (!entry || entry.status !== 'ACTIVE' || !fileUri) continue;

      const reKey = `reup:${entry.relativePath}`;
      const expectedBytes = entry.size ?? 0;
      const lanDelivered = await deliverFileToLanPeers({
        peers: zoneLanPeers,
        lanAuthSecret,
        preferredMode,
        zoneId: activeZoneId,
        entry,
        fileUri,
        baseSha256: entry.sha256,
        deviceName: state.deviceName,
        skipDevices: new Set(entry.syncedDevices ?? []),
        tracker,
        taskKey: reKey,
        msgPrefix: 'Đang cấp lại qua LAN cho',
      });
      for (const d of lanDelivered) knownDevicesSet.add(d);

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
        const b64 = await readPlatformFileBase64(syncDirectoryUri, fileUri, entry.relativePath);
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

    // 5. Lưu bản sao xung đột (.conflict-<device>) & lan truyền lệnh xóa cục bộ lên Cloud
    for (const conf of diff.conflicts) {
      conflictsCount += 1;
      const fileUri = uriMap.get(conf.relativePath);
      if (fileUri) {
        const b64 = await readPlatformFileBase64(syncDirectoryUri, fileUri, conf.relativePath);
        await writePlatformFile(
          syncDirectoryUri,
          uriMap,
          `${conf.relativePath}.conflict-${state.deviceName}`,
          b64,
          true,
        );
      }
      tracker.completeTask(
        `conflict:${conf.relativePath}`,
        'UPLOADING',
        conf.relativePath,
        'Đang lưu bản sao xung đột...',
        0,
      );
    }

    for (const locDel of diff.toMarkDeletedRemotely) {
      await driveDeleteFile(token, finalMap.get(locDel.relativePath)?.driveFileId);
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

    // 6. Ephemeral Relay Auto-Purge & Tombstone GC
    const latestKnownDevices = [...knownDevicesSet].sort((a, b) => a.localeCompare(b));
    const cleanupPlan = planEphemeralRelayCleanup(finalMap.values(), latestKnownDevices);
    for (const p of cleanupPlan.purgedTombstonePaths) {
      finalMap.delete(p);
      relayPurgedCount += 1;
    }
    for (const blob of cleanupPlan.relayBlobsToDelete) {
      await driveDeleteFile(token, blob.driveFileId);
      const updated = cleanupPlan.updatedEntries.find((e) => e.relativePath === blob.relativePath);
      if (updated) finalMap.set(blob.relativePath, updated);
      relayPurgedCount += 1;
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

    const hasOutbound = uploadedCount > 0 || markedDeletedRemotelyCount > 0 || conflictsCount > 0;
    const hasInbound = downloadedCount > 0 || deletedLocallyCount > 0;
    if (hasOutbound || hasInbound) {
      const zoneLabel = activeZoneObj?.zoneName || activeZoneId;
      const lines = [
        hasOutbound
          ? `🔄 [FolderSync Rev #${nextRev} | By: ${state.deviceName}]`
          : `📥 [FolderSync Synced #${nextRev} | On: ${state.deviceName}]`,
        `🌐 Vùng đồng bộ: ${zoneLabel}`,
        uploadedCount > 0 ? `✅ Đã đẩy lên: ${uploadedCount} file` : '',
        downloadedCount > 0 ? `📥 Đã tải về điện thoại: ${downloadedCount} file` : '',
        markedDeletedRemotelyCount > 0 ? `🗑️ Đã xóa: ${markedDeletedRemotelyCount} file` : '',
        deletedLocallyCount > 0 ? `🧹 Đã dọn file bị xóa từ xa: ${deletedLocallyCount} file` : '',
        conflictsCount > 0 ? `⚠️ Xung đột (đã tách bản sao): ${conflictsCount} file` : '',
        hasOutbound ? `📱 Các thiết bị khác có thể kiểm tra list-file.md để đồng bộ ngay!` : '',
      ].filter(Boolean);
      await sendMobileTelegramMessage(state.telegramBot, lines.join('\n'));
    }

    const freeBeforeListWrite = await getPlatformFreeDiskBytes(syncDirectoryUri);
    if (freeBeforeListWrite === null || freeBeforeListWrite >= DISK_MIN_METADATA_BYTES) {
      try {
        await writePlatformFile(syncDirectoryUri, uriMap, LIST_FILE_NAME, serializedMd, false);
      } catch (writeErr) {
        if (!isDiskSpaceError(writeErr)) throw writeErr;
      }
    }

    let lowDiskAlert: ZoneSafetyAlert | null = null;
    if (diskFullDetected) {
      const detected: { availableBytes: number; requiredBytes: number; blockedPaths: string[] } =
        diskFullDetected;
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
          detected,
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
      if (!hadLowDiskBefore) {
        await sendMobileTelegramMessage(
          state.telegramBot,
          formatLowDiskTelegramAlert({
            deviceName: state.deviceName,
            isMobile: true,
            zoneName,
            availableBytes: detected.availableBytes,
            requiredBytes: detected.requiredBytes,
            blockedPaths: detected.blockedPaths,
          }),
        );
      }
    }

    const nextBaseline: Record<string, string> = {};
    for (const e of finalDoc.entries) {
      const hasFileLocally = !e.syncedDevices || e.syncedDevices.includes(state.deviceName);
      if (e.status === 'ACTIVE' && e.sha256 !== '-' && hasFileLocally) {
        nextBaseline[e.relativePath] = e.sha256;
      }
    }

    // Cập nhật ngược memberDevices & listFileDriveId lên zones-registry.json nếu cần
    if (remoteRegistryDoc) {
      const zIdx = remoteRegistryDoc.zones.findIndex((z) => z.zoneId === activeZoneId);
      if (zIdx >= 0) {
        const regZone = remoteRegistryDoc.zones[zIdx];
        const membersChanged =
          [...(regZone.memberDevices ?? [])].sort().join(',') !==
          [...latestKnownDevices].sort().join(',');
        if (membersChanged || (listFileId && regZone.listFileDriveId !== listFileId)) {
          await updateDriveZonesRegistry(token, rootFolderId, (doc) => {
            const idx = doc.zones.findIndex((z) => z.zoneId === activeZoneId);
            if (idx < 0) return false;
            doc.zones[idx].memberDevices = latestKnownDevices;
            if (listFileId) doc.zones[idx].listFileDriveId = listFileId;
            return true;
          }).catch(() => undefined);
          regZone.memberDevices = latestKnownDevices;
          if (listFileId) regZone.listFileDriveId = listFileId;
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
            : preferredMode === 'LAN_ONLY' && allReachableLanPeers.length === 0
              ? 'IDLE'
              : 'CLOUD';

    const finalTransferStatus: TransferRuntimeStatus = {
      preferredMode,
      activeTransport: transportUsed,
      localEndpoints: [],
      reachablePeers: allReachableLanPeers,
      lastCheckedAt: new Date().toISOString(),
      lastMessage:
        allReachableLanPeers.length > 0
          ? `Phát hiện ${allReachableLanPeers.length} thiết bị cùng mạng LAN (${allReachableLanPeers
              .map((p) => `${p.deviceName} ${p.latencyMs}ms`)
              .join(', ')}).`
          : preferredMode === 'CLOUD_ONLY'
            ? 'Đang dùng chế độ thủ công: Chỉ Google Drive.'
            : preferredMode === 'LAN_ONLY'
              ? 'Chế độ Chỉ mạng LAN: chưa phát hiện thiết bị nào cùng mạng nội bộ.'
              : 'Không thấy thiết bị cùng mạng LAN — tự động dùng Google Drive.',
    };

    await patchMobileConfig((latest) => {
      const latestZones = (latest.zones ?? []).map((z) =>
        z.zoneId === activeZoneId
          ? {
              ...z,
              listFileDriveId: listFileId ?? z.listFileDriveId ?? null,
              lastSyncedRevision: nextRev,
              lastSyncedAt: nowIso,
              memberDevices: latestKnownDevices,
            }
          : z,
      );
      const mergedZones = remoteRegistryDoc
        ? mergeRemoteZonesIntoLocal({
            localZones: latestZones,
            remoteZones: remoteRegistryDoc.zones,
            hasRemoteRegistry: Boolean(remoteRegistryFileId),
            activeZoneId: latest.activeZoneId,
          }).zones
        : latestZones;

      const isStillActiveZone = latest.activeZoneId === activeZoneId;
      const nextSafetyAlerts = { ...(latest.safetyAlerts ?? {}) };
      if (lowDiskAlert) nextSafetyAlerts[activeZoneId] = lowDiskAlert;
      else delete nextSafetyAlerts[activeZoneId];

      return {
        ...latest,
        lanAuthSecret: lanAuthSecret ?? latest.lanAuthSecret ?? null,
        lastTransferStatus: finalTransferStatus,
        lastSyncedRevision: isStillActiveZone ? nextRev : latest.lastSyncedRevision,
        lastSyncedAt: isStillActiveZone ? nowIso : latest.lastSyncedAt,
        baselineHashes: isStillActiveZone ? nextBaseline : latest.baselineHashes,
        zoneBaselines: { ...(latest.zoneBaselines ?? {}), [activeZoneId]: nextBaseline },
        localFileStatCache: { ...(latest.localFileStatCache ?? {}), [activeZoneId]: nextStatCache },
        zones: mergedZones,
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
      syncInFlight = false;
      report(null);
    }
}
