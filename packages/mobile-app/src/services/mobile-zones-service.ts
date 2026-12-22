/**
 * Quản lý Vùng đồng bộ, Safety Guard, chuyển thư mục và dò LAN cho FolderSync Mobile.
 */
import {
  DEFAULT_ZONE_ID,
  DEFAULT_ZONE_NAME,
  DISK_SAFETY_MARGIN_BYTES,
  LIST_FILE_NAME,
  buildZoneSafetyAlertMessage,
  computeZoneDeleteQuorum,
  mergeRemoteZonesIntoLocal,
  parseListFile,
  planEphemeralRelayCleanup,
  serializeListFile,
  slugifyZoneId,
  type ActiveTransferTransport,
  type ListFileDocument,
  type LocalZoneBinding,
  type SwitchFolderMode,
  type SyncProgress,
  type SyncRunSummary,
  type TransferRuntimeStatus,
  type ZoneDeleteQuorumInfo,
  type ZoneSafetyAlert,
  type ZoneSafetyResolutionAction,
} from '@foldersync/shared';
import {
  getValidMobileAccessToken,
  loadMobileConfig,
  patchMobileConfig,
  type MobileAppState,
} from '../storage/mobile-config';
import {
  copyDirectoryFilesFlat,
  createNativeSafSubdirectory,
  getPlatformFreeDiskBytes,
  inspectSafDirectoryExistingFiles,
  probeMobileLanPeers,
  requestSyncDirectoryUri,
  scanPlatformDirectoryFast,
  writePlatformFile,
} from '../storage/platform-fs';
import {
  driveDeleteFile,
  driveDownloadText,
  driveSearchFirstId,
  ensureDriveWorkspace,
  ensureZoneDriveFolder,
  readDriveZonesRegistry,
  updateDriveZonesRegistry,
  uploadTextOrBase64ToDrive,
} from './mobile-drive-api';

/** Helper cập nhật `activeZoneId` & `syncDirectoryUri` an toàn khi rời/xóa một vùng. */
function applyZoneRemovalToLocalState(
  latest: MobileAppState,
  zoneId: string,
  nextZones: LocalZoneBinding[],
  clearAlert = true,
): MobileAppState {
  const nextSafetyAlerts = { ...(latest.safetyAlerts ?? {}) };
  if (clearAlert) delete nextSafetyAlerts[zoneId];
  const fallback = nextZones.find((z) => z.joined && z.localFolderPath);
  const switching = latest.activeZoneId === zoneId;
  return {
    ...latest,
    activeZoneId: switching ? (fallback?.zoneId ?? DEFAULT_ZONE_ID) : latest.activeZoneId,
    syncDirectoryUri: switching ? (fallback?.localFolderPath ?? null) : latest.syncDirectoryUri,
    zones: nextZones,
    safetyAlerts: nextSafetyAlerts,
  };
}

export type MobileExistingFolderStrategy = 'MERGE_ALL' | 'CREATE_SUBFOLDER';

/** Tạo tên thư mục con gợi ý gọn đẹp khi người dùng chọn tách riêng dữ liệu trong thư mục đã có sẵn file. */
export function buildSuggestedSubfolderName(zoneName?: string): string {
  const slug = slugifyZoneId(zoneName || '')
    .replace(/^zone-/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '');
  if (!slug || slug === 'default-zone' || slug === 'default') return 'FolderSync';
  return `FolderSync_${slug}`;
}

/** Mở SAF picker, kiểm tra trùng vùng và đếm nhanh số tệp sẵn có trong thư mục vừa chọn. */
export async function pickSafFolderWithInspection(options?: {
  excludeZoneId?: string;
  suggestedLabel?: string;
}): Promise<{ folderUri: string; existingCount: number; samplePaths: string[] } | null> {
  const folderUri = await requestSyncDirectoryUri(options?.suggestedLabel);
  if (!folderUri) return null;

  const current = await loadMobileConfig();
  const duplicateZone = (current.zones ?? []).find(
    (z) => z.zoneId !== options?.excludeZoneId && z.joined && z.localFolderPath === folderUri,
  );
  if (duplicateZone) {
    throw new Error(
      `Thư mục này đang được gắn cho vùng "${duplicateZone.zoneName}" (${duplicateZone.zoneId}). Hãy chọn thư mục khác để tránh xung đột list-file.md.`,
    );
  }

  const inspection = await inspectSafDirectoryExistingFiles(folderUri);
  return { folderUri, ...inspection };
}

async function resolveFolderUriWithStrategy(
  folderUri: string,
  strategy: MobileExistingFolderStrategy | undefined,
  zoneName?: string,
  excludeZoneId?: string,
): Promise<string> {
  if (strategy !== 'CREATE_SUBFOLDER') return folderUri;
  const subDirName = buildSuggestedSubfolderName(zoneName);
  const subUri = await createNativeSafSubdirectory(folderUri, subDirName);
  const current = await loadMobileConfig();
  const duplicateZone = (current.zones ?? []).find(
    (z) => z.zoneId !== excludeZoneId && z.joined && z.localFolderPath === subUri,
  );
  if (duplicateZone) {
    throw new Error(
      `Thư mục con "${subDirName}" đang được gắn cho vùng "${duplicateZone.zoneName}" (${duplicateZone.zoneId}).`,
    );
  }
  return subUri;
}

/** Chọn hoặc đổi thư mục đồng bộ SAF cho vùng hiện tại. */
export async function pickAndSwitchAndroidSyncFolder(
  mode: SwitchFolderMode,
  options?: {
    preselectedFolderUri?: string;
    existingDataStrategy?: MobileExistingFolderStrategy;
  },
): Promise<{ state: MobileAppState; copiedCount: number } | null> {
  const current = await loadMobileConfig();
  const prevDirUri = current.syncDirectoryUri;
  const activeZoneId = current.activeZoneId || DEFAULT_ZONE_ID;
  const activeZoneObj = (current.zones ?? []).find((z) => z.zoneId === activeZoneId);

  const rawDirUri =
    options?.preselectedFolderUri ?? (await requestSyncDirectoryUri(activeZoneObj?.zoneName));
  if (!rawDirUri) return null;

  const newDirUri = await resolveFolderUriWithStrategy(
    rawDirUri,
    options?.existingDataStrategy,
    activeZoneObj?.zoneName,
    activeZoneId,
  );

  const duplicateZone = (current.zones ?? []).find(
    (z) => z.zoneId !== activeZoneId && z.joined && z.localFolderPath === newDirUri,
  );
  if (duplicateZone) {
    throw new Error(
      `Thư mục này đang được gắn cho vùng "${duplicateZone.zoneName}" (${duplicateZone.zoneId}). Hãy chọn thư mục khác để tránh xung đột list-file.md.`,
    );
  }

  let copiedCount = 0;
  if (mode === 'COPY_EXISTING' && prevDirUri && prevDirUri !== newDirUri) {
    copiedCount = await copyDirectoryFilesFlat(prevDirUri, newDirUri);
  }

  const nextRevision = mode === 'POINT_ONLY' ? 0 : current.lastSyncedRevision;
  const state = await patchMobileConfig((latest) => {
    const nextBaselines = { ...(latest.zoneBaselines ?? {}) };
    const nextZones = (latest.zones ?? []).map((z) =>
      z.zoneId === activeZoneId
        ? { ...z, localFolderPath: newDirUri, lastSyncedRevision: nextRevision }
        : z,
    );
    if (mode === 'POINT_ONLY') nextBaselines[activeZoneId] = {};
    return {
      ...latest,
      syncDirectoryUri: newDirUri,
      lastSyncedRevision: nextRevision,
      baselineHashes: mode === 'POINT_ONLY' ? {} : latest.baselineHashes,
      zoneBaselines: nextBaselines,
      zones: nextZones,
    };
  });
  return { state, copiedCount };
}

/** Quét danh sách vùng từ `zones-registry.json` trên Drive và đồng bộ vào cấu hình cục bộ. */
export async function discoverAndroidZones(): Promise<MobileAppState> {
  const initialState = await loadMobileConfig();
  const { token, updatedState: state } = await getValidMobileAccessToken(initialState);
  const rootFolderId = await ensureDriveWorkspace(state);
  const { doc: reg } = await readDriveZonesRegistry(token, rootFolderId);
  const hasRemoteRegistry = reg.updatedAt !== new Date(0).toISOString();

  return patchMobileConfig((latest) => {
    const merged = mergeRemoteZonesIntoLocal({
      localZones: latest.zones ?? [],
      remoteZones: reg.zones,
      hasRemoteRegistry,
      activeZoneId: latest.activeZoneId,
      safetyAlerts: latest.safetyAlerts,
    });
    const fallback = merged.zones.find((z) => z.joined && z.localFolderPath);
    return {
      ...latest,
      activeZoneId: merged.activeZoneDeleted
        ? (fallback?.zoneId ?? DEFAULT_ZONE_ID)
        : latest.activeZoneId,
      syncDirectoryUri: merged.activeZoneDeleted
        ? (fallback?.localFolderPath ?? null)
        : latest.syncDirectoryUri,
      zones: merged.zones,
      safetyAlerts: merged.nextSafetyAlerts ?? latest.safetyAlerts,
    };
  });
}

/** Chọn thư mục trên điện thoại để tham gia vùng có sẵn hoặc tạo vùng mới. */
export async function joinOrCreateAndroidZone(params: {
  zoneId?: string;
  zoneName: string;
  description?: string;
  preselectedFolderUri?: string;
  existingDataStrategy?: MobileExistingFolderStrategy;
}): Promise<MobileAppState | null> {
  const rawFolderUri =
    params.preselectedFolderUri ?? (await requestSyncDirectoryUri(params.zoneName));
  if (!rawFolderUri) return null;

  const initialState = await loadMobileConfig();
  const zoneId = params.zoneId || slugifyZoneId(params.zoneName);
  const folderUri = await resolveFolderUriWithStrategy(
    rawFolderUri,
    params.existingDataStrategy,
    params.zoneName,
    zoneId,
  );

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
    await updateDriveZonesRegistry(token, rootFolderId, (reg) => {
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
          driveFolderId: driveFolderId!,
          listFileDriveId: null,
          createdAt: new Date().toISOString(),
          createdBy: state.deviceName,
          memberDevices: [state.deviceName],
        });
      }
    });
  } catch {
    // Cho phép gắn vùng cục bộ ngay cả khi offline
  }

  return patchMobileConfig((latest) => {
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
    return {
      ...latest,
      activeZoneId: zoneId,
      syncDirectoryUri: folderUri,
      lastSyncedRevision: 0,
      baselineHashes: {},
      zoneBaselines: { ...(latest.zoneBaselines ?? {}), [zoneId]: {} },
      zones: [...(latest.zones ?? []).filter((z) => z.zoneId !== zoneId), binding],
    };
  });
}

/** Chuyển vùng đang hoạt động trên điện thoại sang một vùng đã tham gia. */
export async function activateAndroidZone(zoneId: string): Promise<MobileAppState> {
  return patchMobileConfig((current) => {
    const target = (current.zones ?? []).find((z) => z.zoneId === zoneId && z.joined);
    if (!target?.localFolderPath) {
      throw new Error('Vùng này chưa được chọn thư mục trên điện thoại.');
    }
    return {
      ...current,
      activeZoneId: zoneId,
      syncDirectoryUri: target.localFolderPath,
      lastSyncedRevision: target.lastSyncedRevision,
      lastSyncedAt: target.lastSyncedAt,
    };
  });
}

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

  let zoneDeleted = false;
  let folderToDelete: string | null = null;
  await updateDriveZonesRegistry(token, rootFolderId, (reg) => {
    const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
    if (rIdx < 0) return false;
    const nextMembers = (reg.zones[rIdx].memberDevices ?? []).filter((d) => !removedSet.has(d));
    const nextVotes = (reg.zones[rIdx].deleteVotes ?? []).filter((d) => !removedSet.has(d));
    reg.zones[rIdx].memberDevices = nextMembers;
    reg.zones[rIdx].deleteVotes = nextVotes;

    const quorum = computeZoneDeleteQuorum(nextMembers, nextVotes);
    if (zoneId !== DEFAULT_ZONE_ID && nextVotes.length > 0 && quorum.reached) {
      if (reg.zones[rIdx].driveFolderId && reg.zones[rIdx].driveFolderId !== rootFolderId) {
        folderToDelete = reg.zones[rIdx].driveFolderId;
      }
      reg.zones = reg.zones.filter((z) => z.zoneId !== zoneId);
      zoneDeleted = true;
    }
    return true;
  });
  if (folderToDelete) await driveDeleteFile(token, folderToDelete);
  if (zoneDeleted) {
    return { purgedRelayCount: 0, purgedTombstoneCount: 0, listFileId: null, zoneDeleted: true };
  }

  const zoneObj = (state.zones ?? []).find((z) => z.zoneId === zoneId);
  const targetZoneFolderId = await ensureZoneDriveFolder(
    token,
    rootFolderId,
    zoneId,
    zoneObj?.zoneName || DEFAULT_ZONE_NAME,
  );
  let listFileId =
    (zoneId === DEFAULT_ZONE_ID ? state.googleAuth.listFileDriveId : zoneObj?.listFileDriveId) ??
    (await driveSearchFirstId(
      token,
      `name = '${LIST_FILE_NAME}' and '${targetZoneFolderId}' in parents and trashed = false`,
    ));

  let purgedRelayCount = 0;
  let purgedTombstoneCount = 0;
  if (listFileId) {
    const dl = await driveDownloadText(token, listFileId);
    if (dl.ok) {
      const remoteDoc = parseListFile(dl.text);
      const nextKnown = (remoteDoc.knownDevices ?? []).filter((d) => !removedSet.has(d));
      const strippedEntries = remoteDoc.entries.map((e) => ({
        ...e,
        syncedDevices: (e.syncedDevices ?? [e.updatedBy]).filter((d) => !removedSet.has(d)),
      }));
      const plan = planEphemeralRelayCleanup(strippedEntries, nextKnown);
      for (const blob of plan.relayBlobsToDelete) {
        await driveDeleteFile(token, blob.driveFileId);
      }
      purgedRelayCount = plan.relayBlobsToDelete.length;
      purgedTombstoneCount = plan.purgedTombstonePaths.length;

      const nextDoc: ListFileDocument = {
        ...remoteDoc,
        lastUpdatedAt:
          purgedRelayCount + purgedTombstoneCount > 0
            ? new Date().toISOString()
            : remoteDoc.lastUpdatedAt,
        knownDevices: nextKnown,
        entries: plan.updatedEntries,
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

/** Rời khỏi một vùng đồng bộ (giữ nguyên dữ liệu trên điện thoại). */
export async function leaveAndroidZone(zoneId: string): Promise<MobileAppState> {
  const current = await loadMobileConfig();
  const remoteRes = await removeDevicesFromRemoteZone(current, zoneId, [current.deviceName]).catch(
    () => ({ zoneDeleted: false }),
  );
  return patchMobileConfig((latest) => {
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
    return applyZoneRemovalToLocalState(latest, zoneId, nextZones, true);
  });
}

/** Gỡ các thiết bị khác khỏi vùng và kích hoạt Auto-Purge cho thành viên còn lại. */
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
    new Set(deviceNames.map((d) => d.trim()).filter((d) => Boolean(d) && d !== current.deviceName)),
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
  const removedSet = new Set(removedDevices);

  const updatedState = await patchMobileConfig((latest) => {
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
    return applyZoneRemovalToLocalState(latest, zoneId, nextZones, zoneDeleted);
  });
  return { updatedState, removedDevices, purgedRelayCount, purgedTombstoneCount, zoneDeleted };
}

/** Đổi tên hiển thị của vùng trên Cloud và cục bộ. */
export async function renameAndroidZone(zoneId: string, newZoneName: string): Promise<MobileAppState> {
  const trimmed = newZoneName.trim();
  if (!trimmed) throw new Error('Tên vùng mới không được để trống.');

  const initialState = await loadMobileConfig();
  const { token, updatedState: state } = await getValidMobileAccessToken(initialState);
  const rootFolderId = await ensureDriveWorkspace(state);
  await updateDriveZonesRegistry(token, rootFolderId, (reg) => {
    const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
    if (rIdx < 0) return false;
    reg.zones[rIdx].zoneName = trimmed;
    return true;
  });

  return patchMobileConfig((latest) => ({
    ...latest,
    zones: (latest.zones ?? []).map((z) => (z.zoneId === zoneId ? { ...z, zoneName: trimmed } : z)),
  }));
}

/** Bỏ hoặc rút phiếu đồng thuận xóa vùng (>= 2/3 thành viên). */
export async function voteDeleteAndroidZone(
  zoneId: string,
  approve = true,
): Promise<{ deleted: boolean; updatedState: MobileAppState; quorum: ZoneDeleteQuorumInfo }> {
  if (!zoneId || zoneId === DEFAULT_ZONE_ID) {
    throw new Error('Không thể xóa Vùng Mặc Định (Default) vì đang chứa cấu hình gốc.');
  }
  const initialState = await loadMobileConfig();
  const { token, updatedState: state } = await getValidMobileAccessToken(initialState);
  const rootFolderId = await ensureDriveWorkspace(state);
  const localZone = (state.zones ?? []).find((z) => z.zoneId === zoneId);

  let quorum!: ZoneDeleteQuorumInfo;
  let memberDevices = localZone?.memberDevices ?? [];
  let folderToDelete: string | null = null;

  await updateDriveZonesRegistry(token, rootFolderId, (reg) => {
    const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
    memberDevices = rIdx >= 0 ? reg.zones[rIdx].memberDevices : (localZone?.memberDevices ?? []);
    const currentVotes = rIdx >= 0 ? (reg.zones[rIdx].deleteVotes ?? []) : (localZone?.deleteVotes ?? []);
    const voteSet = new Set(currentVotes.map((v) => v.trim()).filter(Boolean));
    if (approve) voteSet.add(state.deviceName);
    else voteSet.delete(state.deviceName);
    quorum = computeZoneDeleteQuorum(memberDevices, [...voteSet]);

    if (quorum.reached) {
      const df = rIdx >= 0 ? reg.zones[rIdx].driveFolderId : localZone?.driveFolderId;
      if (df && df !== rootFolderId) folderToDelete = df;
      if (rIdx < 0) return false;
      reg.zones = reg.zones.filter((z) => z.zoneId !== zoneId);
      return true;
    }
    if (rIdx < 0) return false;
    reg.zones[rIdx].deleteVotes = quorum.validVotes;
    return true;
  });

  if (folderToDelete) await driveDeleteFile(token, folderToDelete);

  const updatedState = await patchMobileConfig((latest) => {
    if (quorum.reached) {
      return applyZoneRemovalToLocalState(
        latest,
        zoneId,
        (latest.zones ?? []).filter((z) => z.zoneId !== zoneId),
        true,
      );
    }
    return {
      ...latest,
      zones: (latest.zones ?? []).map((z) =>
        z.zoneId === zoneId ? { ...z, memberDevices, deleteVotes: quorum.validVotes } : z,
      ),
    };
  });
  return { deleted: quorum.reached, updatedState, quorum };
}

/** Dò danh sách thiết bị cùng mạng LAN và lưu `lastTransferStatus`. */
export async function probeAndroidLanPeers(): Promise<{
  updatedState: MobileAppState;
  transferStatus: TransferRuntimeStatus;
}> {
  const initial = await loadMobileConfig();
  const preferredMode = initial.transferMode ?? 'AUTO';
  let reachablePeers: Awaited<ReturnType<typeof probeMobileLanPeers>> = [];
  let lanAuthSecret = initial.lanAuthSecret ?? null;
  let activeTransport: ActiveTransferTransport = 'CLOUD';
  let lastMessage = 'Không thấy thiết bị cùng mạng LAN — tự động dùng Google Drive.';

  if (preferredMode === 'CLOUD_ONLY') {
    lastMessage = 'Đang dùng chế độ thủ công: Chỉ Google Drive.';
  } else {
    try {
      const { token, updatedState } = await getValidMobileAccessToken(initial);
      const rootFolderId = await ensureDriveWorkspace(updatedState);
      const { doc: reg } = await readDriveZonesRegistry(token, rootFolderId);
      lanAuthSecret = reg.lanAuthSecret ?? lanAuthSecret;
      reachablePeers = await probeMobileLanPeers({
        selfDeviceName: updatedState.deviceName,
        peers: reg.lanPeers ?? [],
        desktopBridgeUrl: updatedState.desktopBridgeUrl,
        lanAuthSecret,
      });
    } catch {
      // Fallback sang Drive nếu không dò được LAN
    }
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
    lastCheckedAt: new Date().toISOString(),
    lastMessage,
  };
  const updatedState = await patchMobileConfig((latest) => ({
    ...latest,
    lanAuthSecret: lanAuthSecret ?? latest.lanAuthSecret,
    lastTransferStatus: transferStatus,
  }));
  return { updatedState, transferStatus };
}

/** Xử lý các nút hành động trên thẻ Safety Alert (`MISSING_LOCAL_FOLDER`, `MASS_DELETE_GUARD`, `LOW_DISK_SPACE`). */
export async function resolveAndroidZoneSafetyAlert(
  zoneId: string,
  action: ZoneSafetyResolutionAction,
  runSync: (
    reason: string,
    onProgress?: (p: SyncProgress | null) => void,
    options?: { bypassMassDeleteGuard?: boolean },
  ) => Promise<{
    summary: SyncRunSummary;
    document: ListFileDocument;
    uriMap: Map<string, string>;
    pausedAlert?: ZoneSafetyAlert | null;
  }>,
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
  const curFolderUri =
    zoneObj?.localFolderPath ??
    (initialState.activeZoneId === zoneId ? initialState.syncDirectoryUri : null);

  if (action === 'LEAVE_ZONE') {
    await patchMobileConfig((latest) => {
      const nextAlerts = { ...(latest.safetyAlerts ?? {}) };
      delete nextAlerts[zoneId];
      return { ...latest, safetyAlerts: nextAlerts };
    });
    return { updatedState: await leaveAndroidZone(zoneId), summary: null };
  }

  if (action === 'RETRY_AFTER_FREE_SPACE') {
    const prevAlert = initialState.safetyAlerts?.[zoneId];
    if (curFolderUri) {
      const freeBytes = await getPlatformFreeDiskBytes(curFolderUri);
      const neededBytes = prevAlert?.requiredBytes ?? DISK_SAFETY_MARGIN_BYTES;
      if (freeBytes !== null && freeBytes < neededBytes) {
        const updatedAlert: ZoneSafetyAlert = {
          zoneId,
          zoneName: zoneObj?.zoneName || prevAlert?.zoneName || zoneId,
          localFolderPath: curFolderUri,
          kind: 'LOW_DISK_SPACE',
          detectedAt: prevAlert?.detectedAt ?? new Date().toISOString(),
          message: buildZoneSafetyAlertMessage(
            'LOW_DISK_SPACE',
            zoneObj?.zoneName || prevAlert?.zoneName || zoneId,
            prevAlert?.baselineCount ?? 0,
            0,
            0,
            { availableBytes: freeBytes, requiredBytes: neededBytes, blockedPaths: prevAlert?.blockedPaths ?? [] },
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
        const updatedState = await patchMobileConfig((latest) => ({
          ...latest,
          safetyAlerts: { ...(latest.safetyAlerts ?? {}), [zoneId]: updatedAlert },
        }));
        return { updatedState, summary: null, pausedAlert: updatedAlert };
      }
    }
    await patchMobileConfig((latest) => {
      const nextAlerts = { ...(latest.safetyAlerts ?? {}) };
      delete nextAlerts[zoneId];
      return { ...latest, activeZoneId: zoneId, syncDirectoryUri: curFolderUri, safetyAlerts: nextAlerts };
    });
    const syncRes = await runSync('SAFETY_RETRY_DISK_SPACE', onProgress);
    return { updatedState: await loadMobileConfig(), ...syncRes, pausedAlert: syncRes.pausedAlert ?? null };
  }

  if (action === 'RECREATE_AND_RESTORE' || action === 'REBIND_FOLDER') {
    const pickedUri = await requestSyncDirectoryUri(zoneObj?.zoneName);
    if (!pickedUri) return { updatedState: initialState, summary: null, cancelled: true };
    const conflictZone = (initialState.zones ?? []).find(
      (z) => z.zoneId !== zoneId && z.joined && z.localFolderPath === pickedUri,
    );
    if (conflictZone) {
      throw new Error(
        `Thư mục này đang được gắn cho vùng "${conflictZone.zoneName}" (${conflictZone.zoneId}). Hãy chọn thư mục khác.`,
      );
    }
    const resetRev = action === 'REBIND_FOLDER';
    await patchMobileConfig((latest) => {
      const nextAlerts = { ...(latest.safetyAlerts ?? {}) };
      delete nextAlerts[zoneId];
      return {
        ...latest,
        activeZoneId: zoneId,
        syncDirectoryUri: pickedUri,
        lastSyncedRevision: resetRev ? 0 : latest.lastSyncedRevision,
        baselineHashes: {},
        zoneBaselines: { ...(latest.zoneBaselines ?? {}), [zoneId]: {} },
        zones: (latest.zones ?? []).map((z) =>
          z.zoneId === zoneId
            ? { ...z, joined: true, localFolderPath: pickedUri, ...(resetRev ? { lastSyncedRevision: 0 } : {}) }
            : z,
        ),
        safetyAlerts: nextAlerts,
      };
    });
    const syncRes = await runSync(
      resetRev ? 'SAFETY_REBIND_FOLDER' : 'SAFETY_RESTORE_FOLDER',
      onProgress,
    );
    return { updatedState: await loadMobileConfig(), ...syncRes, pausedAlert: syncRes.pausedAlert ?? null };
  }

  if (action === 'CONFIRM_REPLACE_DELETE') {
    await patchMobileConfig((latest) => {
      const nextAlerts = { ...(latest.safetyAlerts ?? {}) };
      delete nextAlerts[zoneId];
      return { ...latest, activeZoneId: zoneId, syncDirectoryUri: curFolderUri, safetyAlerts: nextAlerts };
    });
    const syncRes = await runSync('SAFETY_CONFIRM_REPLACE', onProgress, { bypassMassDeleteGuard: true });
    return { updatedState: await loadMobileConfig(), ...syncRes, pausedAlert: syncRes.pausedAlert ?? null };
  }

  if (action === 'RESTORE_MISSING_KEEP_NEW') {
    if (!curFolderUri) throw new Error('Chưa có thư mục cho vùng này để khôi phục.');
    const fastScan = await scanPlatformDirectoryFast(curFolderUri, { requireExisting: true });
    const activeSet = new Set(fastScan.fileMetaList.map((f) => f.relPath));
    const prevBaseline = initialState.zoneBaselines?.[zoneId] ?? initialState.baselineHashes ?? {};
    const missingSet = new Set<string>();
    const nextZoneBaseline: Record<string, string> = {};
    for (const [k, v] of Object.entries(prevBaseline)) {
      if (activeSet.has(k)) nextZoneBaseline[k] = v;
      else missingSet.add(k);
    }
    if (fastScan.listFileMarkdown) {
      try {
        const parsed = parseListFile(fastScan.listFileMarkdown);
        const cleaned = parsed.entries.filter(
          (e) => !(e.status === 'DELETED' && missingSet.has(e.relativePath)),
        );
        if (cleaned.length !== parsed.entries.length) {
          await writePlatformFile(
            curFolderUri,
            fastScan.uriMap,
            LIST_FILE_NAME,
            serializeListFile({ ...parsed, entries: cleaned }),
            false,
          );
        }
      } catch {
        // Bỏ qua lỗi đọc list-file
      }
    }
    await patchMobileConfig((latest) => {
      const nextAlerts = { ...(latest.safetyAlerts ?? {}) };
      delete nextAlerts[zoneId];
      return {
        ...latest,
        activeZoneId: zoneId,
        syncDirectoryUri: curFolderUri,
        baselineHashes: nextZoneBaseline,
        zoneBaselines: { ...(latest.zoneBaselines ?? {}), [zoneId]: nextZoneBaseline },
        safetyAlerts: nextAlerts,
      };
    });
    const syncRes = await runSync('SAFETY_RESTORE_KEEP_NEW', onProgress);
    return { updatedState: await loadMobileConfig(), ...syncRes, pausedAlert: syncRes.pausedAlert ?? null };
  }

  throw new Error(`Hành động không hợp lệ: ${String(action)}`);
}
