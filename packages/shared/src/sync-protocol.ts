/**
 * Các hàm giao thức đồng bộ thuần (không phụ thuộc Node fs hay React Native)
 * dùng chung giữa `@foldersync/desktop-agent` và `@foldersync/mobile-app`:
 * - Thực thi đồng thời giới hạn concurrency (`runWithConcurrency`).
 * - Ghi nhận ACK thiết bị cục bộ (`reconcileLocalDeviceAcks`).
 * - Lập kế hoạch tự hủy bản tạm trên Drive & dọn tombstone `DELETED` (`planEphemeralRelayCleanup`).
 * - Sắp xếp ưu tiên peer LAN (`orderLanPeersForFile`).
 * - Hợp nhất danh sách vùng đồng bộ từ Cloud (`mergeRemoteZonesIntoLocal`).
 * - Tạo tin nhắn cảnh báo Telegram khi đầy bộ nhớ (`formatLowDiskTelegramAlert`).
 */
import { DEFAULT_ZONE_ID } from './list-file-codec.js';
import { formatDiskBytes } from './sync-safety.js';
import type {
  FileIndexEntry,
  LocalZoneBinding,
  ReachableLanPeer,
  SyncZoneMetadata,
  ZoneSafetyAlert,
} from './types.js';

/** Chạy danh sách tác vụ bất đồng bộ với số luồng đồng thời tối đa `limit`. */
export async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

/**
 * Ghi nhận ACK (`syncedDevices`) cho các entry đã khớp SHA-256 cục bộ hoặc đã xóa xong trên máy này,
 * làm cơ sở cho Ephemeral Relay Auto-Purge & Tombstone GC.
 */
export function reconcileLocalDeviceAcks(
  remoteEntries: FileIndexEntry[],
  localActiveMap: Map<string, FileIndexEntry>,
  deviceName: string,
): { finalEntriesMap: Map<string, FileIndexEntry>; syncedDevicesAckChanged: boolean } {
  let syncedDevicesAckChanged = false;
  const finalEntriesMap = new Map<string, FileIndexEntry>();

  for (const entry of remoteEntries) {
    const localMatch = localActiveMap.get(entry.relativePath);
    const shouldAck =
      (entry.status === 'ACTIVE' && Boolean(localMatch) && localMatch!.sha256 === entry.sha256) ||
      (entry.status === 'DELETED' && !localMatch);

    if (shouldAck) {
      const prevSynced = entry.syncedDevices ?? [entry.updatedBy];
      const mergedSynced = Array.from(new Set([...prevSynced, deviceName]));
      if (!entry.syncedDevices || mergedSynced.length !== prevSynced.length) {
        syncedDevicesAckChanged = true;
      }
      finalEntriesMap.set(entry.relativePath, { ...entry, syncedDevices: mergedSynced });
    } else {
      finalEntriesMap.set(entry.relativePath, entry);
    }
  }

  return { finalEntriesMap, syncedDevicesAckChanged };
}

/**
 * Tính toán các bản tạm trên Google Drive (`ACTIVE`) cần tự hủy và các dòng `DELETED` cần xóa sổ
 * khi có từ 2 thiết bị trở lên và toàn bộ `knownDevices` đã xác nhận đồng bộ xong.
 */
export function planEphemeralRelayCleanup(
  entries: Iterable<FileIndexEntry>,
  knownDevices: string[],
): {
  updatedEntries: FileIndexEntry[];
  relayBlobsToDelete: Array<{ relativePath: string; driveFileId: string }>;
  purgedTombstonePaths: string[];
} {
  const updatedEntries: FileIndexEntry[] = [];
  const relayBlobsToDelete: Array<{ relativePath: string; driveFileId: string }> = [];
  const purgedTombstonePaths: string[] = [];

  if (knownDevices.length < 2) {
    return { updatedEntries: [...entries], relayBlobsToDelete, purgedTombstonePaths };
  }

  for (const entry of entries) {
    const syncedList = entry.syncedDevices ?? [entry.updatedBy];
    const allKnownSynced = knownDevices.every((dev) => syncedList.includes(dev));

    if (!allKnownSynced) {
      updatedEntries.push(entry);
      continue;
    }

    if (entry.status === 'DELETED') {
      purgedTombstonePaths.push(entry.relativePath);
      continue;
    }

    if (
      entry.status === 'ACTIVE' &&
      entry.driveFileId &&
      entry.driveFileId !== '-' &&
      !entry.requestUpload
    ) {
      relayBlobsToDelete.push({ relativePath: entry.relativePath, driveFileId: entry.driveFileId });
      updatedEntries.push({
        ...entry,
        driveFileId: '-',
        syncedDevices: syncedList,
        requestUpload: false,
      });
      continue;
    }

    updatedEntries.push(entry);
  }

  return { updatedEntries, relayBlobsToDelete, purgedTombstonePaths };
}

/**
 * Sắp xếp danh sách peer LAN theo độ ưu tiên khi tải một file:
 * máy vừa cập nhật file (2) -> máy đã có bản sao (1) -> máy khác (0), tie-break theo độ trễ thấp nhất.
 */
export function orderLanPeersForFile(
  peers: ReachableLanPeer[],
  entry: Pick<FileIndexEntry, 'updatedBy' | 'syncedDevices'>,
): ReachableLanPeer[] {
  const syncedSet = new Set(entry.syncedDevices ?? [entry.updatedBy]);
  const score = (p: ReachableLanPeer) =>
    p.deviceName === entry.updatedBy ? 2 : syncedSet.has(p.deviceName) ? 1 : 0;
  return [...peers].sort((a, b) => score(b) - score(a) || a.latencyMs - b.latencyMs);
}

/**
 * Hợp nhất danh sách vùng đồng bộ từ `zones-registry.json` (Cloud) vào danh sách `LocalZoneBinding` trên thiết bị.
 */
export function mergeRemoteZonesIntoLocal(params: {
  localZones: LocalZoneBinding[];
  remoteZones: SyncZoneMetadata[];
  hasRemoteRegistry: boolean;
  activeZoneId: string;
  safetyAlerts?: Record<string, ZoneSafetyAlert>;
}): {
  zones: LocalZoneBinding[];
  changed: boolean;
  activeZoneDeleted: boolean;
  deletedZoneIds: string[];
  nextSafetyAlerts?: Record<string, ZoneSafetyAlert>;
} {
  const localMap = new Map<string, LocalZoneBinding>();
  for (const z of params.localZones) {
    localMap.set(z.zoneId, { ...z });
  }

  let changed = false;
  const remoteIds = new Set(params.remoteZones.map((rz) => rz.zoneId));

  for (const rz of params.remoteZones) {
    const existing = localMap.get(rz.zoneId);
    if (existing) {
      const prevMembers = [...(existing.memberDevices ?? [])].sort().join(',');
      const nextMembers = [...(rz.memberDevices ?? [])].sort().join(',');
      const prevVotes = [...(existing.deleteVotes ?? [])].sort().join(',');
      const nextVotes = [...(rz.deleteVotes ?? [])].sort().join(',');
      const nextName = rz.zoneName || existing.zoneName;
      const nextDesc = rz.description ?? existing.description;
      if (
        prevMembers !== nextMembers ||
        prevVotes !== nextVotes ||
        nextName !== existing.zoneName ||
        nextDesc !== existing.description
      ) {
        changed = true;
        localMap.set(rz.zoneId, {
          ...existing,
          zoneName: nextName,
          description: nextDesc,
          driveFolderId: rz.driveFolderId || existing.driveFolderId,
          listFileDriveId: rz.listFileDriveId ?? existing.listFileDriveId,
          memberDevices: rz.memberDevices ?? [],
          deleteVotes: rz.deleteVotes ?? [],
        });
      }
    } else {
      changed = true;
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
        memberDevices: rz.memberDevices ?? [],
        deleteVotes: rz.deleteVotes ?? [],
      });
    }
  }

  const deletedZoneIds: string[] = [];
  let activeZoneDeleted = false;
  const nextSafetyAlerts = params.safetyAlerts ? { ...params.safetyAlerts } : undefined;

  if (params.hasRemoteRegistry) {
    for (const zId of [...localMap.keys()]) {
      if (zId !== DEFAULT_ZONE_ID && !remoteIds.has(zId)) {
        changed = true;
        localMap.delete(zId);
        deletedZoneIds.push(zId);
        if (nextSafetyAlerts) {
          delete nextSafetyAlerts[zId];
        }
        if (params.activeZoneId === zId) {
          activeZoneDeleted = true;
        }
      }
    }
  }

  return {
    zones: [...localMap.values()],
    changed,
    activeZoneDeleted,
    deletedZoneIds,
    nextSafetyAlerts,
  };
}

/** Tạo nội dung thông báo Telegram cảnh báo đầy bộ nhớ (dùng chung cho Desktop và Mobile). */
export function formatLowDiskTelegramAlert(params: {
  deviceName: string;
  isMobile?: boolean;
  zoneName: string;
  availableBytes: number;
  requiredBytes: number;
  blockedPaths: string[];
}): string {
  const preview = params.blockedPaths.slice(0, 3).join(', ');
  const extra =
    params.blockedPaths.length > 3 ? ` (+${params.blockedPaths.length - 3} file khác)` : '';
  const deviceLine = params.isMobile
    ? `📱 Thiết bị: ${params.deviceName}`
    : `💻 Thiết bị: ${params.deviceName}`;
  const noteLine = params.isMobile
    ? `ℹ️ Chỉ tạm dừng tải về trên ${params.deviceName}; các máy khác vẫn đồng bộ bình thường.`
    : `ℹ️ Chỉ tạm dừng tải về trên ${params.deviceName}; các máy khác vẫn đồng bộ bình thường. Lưu ý Google Drive sẽ tạm giữ bản trung chuyển cho tới khi giải phóng bộ nhớ hoặc rời vùng.`;

  return [
    `💾 [FolderSync Cảnh Báo Đầy Bộ Nhớ]`,
    deviceLine,
    `🌐 Vùng đồng bộ: ${params.zoneName}`,
    `📉 Còn trống: ${formatDiskBytes(params.availableBytes)} · Cần tối thiểu: ${formatDiskBytes(params.requiredBytes)}`,
    params.blockedPaths.length > 0 ? `⏸️ Đang hoãn tải: ${preview}${extra}` : '',
    noteLine,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Hợp nhất các tác vụ bất đồng bộ đang chạy song song cho cùng một khóa (tự giải phóng sau khi xong). */
export function createKeyedSingleFlight<T>() {
  const inFlight = new Map<string, Promise<T>>();
  return (key: string, task: () => Promise<T>): Promise<T> => {
    const existing = inFlight.get(key);
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(task)
      .finally(() => {
        if (inFlight.get(key) === promise) {
          inFlight.delete(key);
        }
      });
    inFlight.set(key, promise);
    return promise;
  };
}

/** Tuần tự hóa các tác vụ bất đồng bộ chia sẻ cùng một khóa; các khóa khác nhau vẫn chạy song song. */
export function createKeyedMutex() {
  const tails = new Map<string, Promise<void>>();
  return async <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const prev = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    tails.set(key, tail);
    await prev;
    try {
      return await task();
    } finally {
      release();
      if (tails.get(key) === tail) {
        tails.delete(key);
      }
    }
  };
}
