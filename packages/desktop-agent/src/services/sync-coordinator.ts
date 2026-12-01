/**
 * @module sync-coordinator
 * Bộ điều phối đồng bộ trung tâm (SyncCoordinator) của Desktop Agent:
 * - Quản lý trạng thái đồng bộ, hàng đợi chống chạy chồng chéo và baseline 3 chiều (`sync-state.json`).
 * - Vận hành vòng lặp kiểm tra nền (`pollRemoteChangesOnce`) và phản ứng với watcher/Telegram.
 * - Quản lý vòng đời đa vùng (multi-zone), bỏ phiếu đồng thuận xóa vùng (quorum >= 2/3) và 5 hành động xử lý cảnh báo an toàn.
 * - Thực thi chu kỳ đồng bộ 5 pha (`performSyncCycle`), bao gồm Ephemeral Relay Auto-Purge và Tombstone GC.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_ZONE_ID,
  DEFAULT_ZONE_NAME,
  DISK_MIN_METADATA_BYTES,
  DISK_SAFETY_MARGIN_BYTES,
  LIST_FILE_NAME,
  SYNC_TMP_DIR_NAME,
  SyncProgressTracker,
  buildZoneSafetyAlertMessage,
  calculateRequiredDownloadBytes,
  computeZoneDeleteQuorum,
  diffListFiles,
  evaluateMassDeleteGuard,
  formatDiskBytes,
  isDiskSpaceError,
  slugifyZoneId,
  type ActiveTransferTransport,
  type ExistingDataStrategy,
  type FileIndexEntry,
  type LanPeerInfo,
  type ListFileDocument,
  type LocalZoneBinding,
  type ReachableLanPeer,
  type SyncLogEntry,
  type SyncLogLevel,
  type SyncProgress,
  type SyncProgressPhase,
  type SyncRunSummary,
  type SyncStatusSnapshot,
  type SyncZoneMetadata,
  type TransferModePreference,
  type TransferRuntimeStatus,
  type ZoneDeleteQuorumInfo,
  type ZoneSafetyAlert,
  type ZoneSafetyResolutionAction,
  type ZonesRegistryDocument,
} from '@foldersync/shared';
import type { ConfigService } from './config-service.js';
import type { FolderChangedEvent, FolderService } from './folder-service.js';
import type { FileIndexer } from './file-indexer.js';
import type { FolderMissingEvent, FolderWatcher, IndexUpdatedEvent } from './folder-watcher.js';
import type { CloudStorageProvider, TransferProgressCallback } from './cloud-storage.js';
import {
  downloadFileFromLanPeer,
  getLocalLanEndpoints,
  probeLanPeers,
  uploadFileToLanPeer,
} from './lan-transfer-service.js';
import type {
  TelegramNotificationErrorEvent,
  TelegramNotificationSentEvent,
  TelegramRemoteTriggerEvent,
  TelegramService,
} from './telegram-service.js';

/** Bản ghi baseline SHA-256 và thư mục gắn với từng vùng đồng bộ để phục vụ 3-way diff. */
interface ZoneBaselineRecord {
  folderPath: string | null;
  baselineHashes: Record<string, string>;
  lastSyncedAt: string | null;
}

/** Cấu trúc trạng thái đồng bộ bền vững lưu tại `sync-state.json` (gồm baseline tổng và baseline theo từng vùng). */
interface PersistedSyncState {
  folderPath: string | null;
  baselineHashes: Record<string, string>;
  lastSyncedAt: string | null;
  zoneBaselines?: Record<string, ZoneBaselineRecord>;
}

/**
 * Điều phối viên trung tâm cho toàn bộ luồng đồng bộ 2 chiều, quản lý đa vùng và bảo vệ dữ liệu cục bộ.
 */
export class SyncCoordinator extends EventEmitter {
  private isSyncing = false;
  private isPollingBg = false;
  private bgTimer: NodeJS.Timeout | null = null;
  // Cờ tạm chặn listener `folderChanged` / `indexUpdated` khi chính coordinator đang chủ động chuyển thư mục (tránh trigger sync kép).
  private suppressFolderSwitchEvent = false;
  // Lưu lý do sync phát sinh trong lúc đang bận `isSyncing` để chạy bù ngay sau khi chu kỳ hiện tại kết thúc.
  private pendingSyncReason: string | null = null;
  private lastSyncedAt: string | null = null;
  private lastError: string | null = null;
  private lastSummary: SyncRunSummary | null = null;
  private currentProgress: SyncProgress | null = null;
  private readonly logs: SyncLogEntry[] = [];
  private readonly maxLogs = 150;
  private readonly stateFilePath: string;
  private readonly transferConcurrency = 8;
  private readonly safetyAlerts = new Map<string, ZoneSafetyAlert>();
  private stateWriteChain: Promise<void> = Promise.resolve();
  private readonly pendingLanBaselines = new Map<string, Record<string, string>>();
  private listeningPort: number | null = null;
  private customLanEndpoints: string[] | null = null;
  private reachableLanPeers: ReachableLanPeer[] = [];
  private lastLanCheckedAt: string | null = null;
  private lanProbeCacheAt = 0;
  private readonly lanProbeCacheTtlMs = 20_000;
  private readonly lanOnlyLastSkippedAt = new Map<string, number>();
  private lastRegistryRefreshAt = 0;
  private lanIdleTimeoutMs = 15_000;
  private diskSafetyMarginBytes = DISK_SAFETY_MARGIN_BYTES;
  private readonly diskMinMetadataBytes = DISK_MIN_METADATA_BYTES;
  private diskSpaceChecker: (targetPath: string) => Promise<number | null> = async (targetPath) => {
    let cur = path.resolve(targetPath);
    for (let i = 0; i < 6; i++) {
      try {
        const st = await fs.statfs(cur);
        return Number(st.bavail) * Number(st.bsize);
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    return null;
  };
  private activeTransport: ActiveTransferTransport = 'IDLE';
  private lastTransferMessage: string | null = null;

  private readonly onIndexUpdatedBound: (evt: IndexUpdatedEvent) => void;
  private readonly onFolderMissingBound: (evt: FolderMissingEvent) => void;
  private readonly onFolderChangedBound: (evt: FolderChangedEvent) => void;
  private readonly onTelegramTriggerBound: (evt: TelegramRemoteTriggerEvent) => void;
  private readonly onTelegramSentBound: (evt: TelegramNotificationSentEvent) => void;
  private readonly onTelegramErrorBound: (evt: TelegramNotificationErrorEvent) => void;

  constructor(
    private readonly configService: ConfigService,
    private readonly folderService: FolderService,
    private readonly fileIndexer: FileIndexer,
    private readonly folderWatcher: FolderWatcher,
    private readonly cloudProvider: CloudStorageProvider,
    private readonly telegramService?: TelegramService,
  ) {
    super();

    const cfgFile = this.configService.getConfigFilePath();
    this.stateFilePath = path.join(path.dirname(cfgFile), 'sync-state.json');

    this.onIndexUpdatedBound = (evt: IndexUpdatedEvent) => {
      if (this.suppressFolderSwitchEvent) {
        return;
      }
      void this.handleLocalWatcherIndexUpdated(evt).catch(() => undefined);
    };

    this.onFolderMissingBound = (evt: FolderMissingEvent) => {
      void this.handleWatcherFolderMissing(evt).catch(() => undefined);
    };

    this.onFolderChangedBound = (evt: FolderChangedEvent) => {
      void this.handleFolderSwitched(evt).catch(() => undefined);
    };

    this.onTelegramTriggerBound = (evt: TelegramRemoteTriggerEvent) => {
      void this.handleTelegramTrigger(evt).catch(() => undefined);
    };

    this.onTelegramSentBound = (evt: TelegramNotificationSentEvent) => {
      this.appendLog(
        'SUCCESS',
        'TELEGRAM_SENT',
        `📨 Đã gửi thông báo đồng bộ Rev #${evt.revision} về Telegram (Chat ID: ${evt.chatId}).`,
      );
    };

    this.onTelegramErrorBound = (evt: TelegramNotificationErrorEvent) => {
      this.appendLog(
        'WARN',
        'TELEGRAM_ERROR',
        `⚠️ Không gửi được thông báo Telegram (Chat ID: ${evt.chatId}): ${evt.error}`,
      );
    };

    this.folderWatcher.on('indexUpdated', this.onIndexUpdatedBound);
    this.folderWatcher.on('folderMissing', this.onFolderMissingBound);
    this.folderService.on('folderChanged', this.onFolderChangedBound);
    if (this.telegramService) {
      this.telegramService.on('remoteTrigger', this.onTelegramTriggerBound);
      this.telegramService.on('notificationSent', this.onTelegramSentBound);
      this.telegramService.on('notificationError', this.onTelegramErrorBound);
    }
  }

  public dispose(): void {
    this.stopBackgroundSync();
    this.folderWatcher.off('indexUpdated', this.onIndexUpdatedBound);
    this.folderWatcher.off('folderMissing', this.onFolderMissingBound);
    this.folderService.off('folderChanged', this.onFolderChangedBound);
    if (this.telegramService) {
      this.telegramService.off('remoteTrigger', this.onTelegramTriggerBound);
      this.telegramService.off('notificationSent', this.onTelegramSentBound);
      this.telegramService.off('notificationError', this.onTelegramErrorBound);
    }
  }

  /**
   * Khởi chạy bộ kiểm tra đồng bộ ngầm 2 chiều định kỳ cho tất cả các Vùng đang tham gia (joined: true),
   * hoạt động độc lập kể cả khi người dùng chưa bật Telegram Bot.
   */
  public startBackgroundSync(intervalMs = 15000): void {
    if (this.bgTimer) return;
    void this.cleanupStaleTmpFilesForJoinedZones().catch(() => undefined);
    this.bgTimer = setInterval(() => {
      void this.pollRemoteChangesOnce();
    }, intervalMs);
  }

  public stopBackgroundSync(): void {
    if (this.bgTimer) {
      clearInterval(this.bgTimer);
      this.bgTimer = null;
    }
  }

  public getSafetyAlerts(): ZoneSafetyAlert[] {
    return [...this.safetyAlerts.values()];
  }

  public getSafetyAlert(zoneId: string): ZoneSafetyAlert | undefined {
    return this.safetyAlerts.get(zoneId);
  }

  /** Cho phép test giả lập dung lượng ổ đĩa trống còn lại (byte). */
  public setDiskSpaceCheckerForTesting(
    fn: ((targetPath: string) => Promise<number | null>) | null,
  ): void {
    this.diskSpaceChecker =
      fn ??
      (async (targetPath) => {
        let cur = path.resolve(targetPath);
        for (let i = 0; i < 6; i++) {
          try {
            const st = await fs.statfs(cur);
            return Number(st.bavail) * Number(st.bsize);
          } catch {
            const parent = path.dirname(cur);
            if (parent === cur) break;
            cur = parent;
          }
        }
        return null;
      });
  }

  /** Cho phép test điều chỉnh ngưỡng đệm an toàn khi kiểm tra dung lượng đĩa. */
  public setDiskSafetyMarginBytesForTesting(bytes: number | null): void {
    this.diskSafetyMarginBytes = bytes ?? DISK_SAFETY_MARGIN_BYTES;
  }

  /** Trả về số byte trống hiện tại trên phân vùng chứa `targetPath` (hoặc `null` nếu không đọc được). */
  public async getFreeDiskBytes(targetPath: string): Promise<number | null> {
    try {
      return await this.diskSpaceChecker(targetPath);
    } catch {
      return null;
    }
  }

  /** Tính số byte trống tối thiểu cần có để tải một file kích thước `fileSizeBytes`. */
  public getRequiredDownloadBytes(fileSizeBytes: number): number {
    return calculateRequiredDownloadBytes(fileSizeBytes, {
      safetyMarginBytes: this.diskSafetyMarginBytes,
    });
  }

  /** Dọn các file `.tmp` cũ bị bỏ sót trong `.sync_tmp/` quá `maxAgeMs` (mặc định 1 giờ). */
  public async cleanupStaleTmpFiles(
    syncFolderPath: string,
    maxAgeMs = 60 * 60 * 1000,
  ): Promise<number> {
    const tmpDir = path.join(syncFolderPath, SYNC_TMP_DIR_NAME);
    let entries: string[];
    try {
      entries = await fs.readdir(tmpDir);
    } catch {
      return 0;
    }
    const cutoff = Date.now() - maxAgeMs;
    let removed = 0;
    for (const name of entries) {
      if (!name.endsWith('.tmp')) continue;
      const fullPath = path.join(tmpDir, name);
      try {
        const st = await fs.stat(fullPath);
        if (st.isFile() && st.mtimeMs <= cutoff) {
          await fs.rm(fullPath, { force: true });
          removed += 1;
        }
      } catch {
        // Bỏ qua file vừa bị xóa
      }
    }
    return removed;
  }

  private async cleanupStaleTmpFilesForJoinedZones(): Promise<void> {
    const cfg = await this.configService.loadConfig();
    const dirs = new Set<string>();
    for (const z of cfg.zones ?? []) {
      if (z.joined && z.localFolderPath) dirs.add(z.localFolderPath);
    }
    if (cfg.syncFolderPath && dirs.size === 0) {
      dirs.add(cfg.syncFolderPath);
    }
    for (const dir of dirs) {
      await this.cleanupStaleTmpFiles(dir);
    }
  }

  /**
   * Kích hoạt hoặc cập nhật cảnh báo `LOW_DISK_SPACE` cho vùng khi bộ nhớ cục bộ bị đầy.
   * Chỉ gửi thông báo Telegram và ghi log cảnh báo một lần duy nhất khi mới chuyển sang trạng thái đầy bộ nhớ.
   */
  public async reportLowDiskSpace(params: {
    zoneId: string;
    zoneName: string;
    localFolderPath: string;
    availableBytes: number;
    requiredBytes: number;
    blockedPaths: string[];
    baselineCount?: number;
  }): Promise<ZoneSafetyAlert> {
    const prev = this.safetyAlerts.get(params.zoneId);
    const hadLowDiskBefore = prev?.kind === 'LOW_DISK_SPACE';
    const mergedBlocked = Array.from(
      new Set([...(hadLowDiskBefore ? (prev?.blockedPaths ?? []) : []), ...params.blockedPaths]),
    ).slice(0, 20);
    const maxRequired = Math.max(
      params.requiredBytes,
      hadLowDiskBefore ? (prev?.requiredBytes ?? 0) : 0,
    );
    const alert: ZoneSafetyAlert = {
      zoneId: params.zoneId,
      zoneName: params.zoneName,
      localFolderPath: params.localFolderPath,
      kind: 'LOW_DISK_SPACE',
      detectedAt: hadLowDiskBefore && prev?.detectedAt ? prev.detectedAt : new Date().toISOString(),
      message: buildZoneSafetyAlertMessage(
        'LOW_DISK_SPACE',
        params.zoneName,
        params.baselineCount ?? prev?.baselineCount ?? 0,
        0,
        0,
        {
          availableBytes: params.availableBytes,
          requiredBytes: maxRequired,
          blockedPaths: mergedBlocked,
        },
      ),
      baselineCount: params.baselineCount ?? prev?.baselineCount ?? 0,
      missingCount: 0,
      addedCount: 0,
      sampleMissingPaths: [],
      sampleAddedPaths: [],
      availableBytes: params.availableBytes,
      requiredBytes: maxRequired,
      blockedPaths: mergedBlocked,
    };

    this.setSafetyAlert(alert);

    if (!hadLowDiskBefore && this.telegramService) {
      const cfg = await this.configService.loadConfig();
      const previewFiles = mergedBlocked.slice(0, 3).join(', ');
      const extraCount = mergedBlocked.length > 3 ? ` (+${mergedBlocked.length - 3} file khác)` : '';
      const alertText = [
        `💾 [FolderSync Cảnh Báo Đầy Bộ Nhớ]`,
        `💻 Thiết bị: ${cfg.deviceName}`,
        `🌐 Vùng đồng bộ: ${params.zoneName}`,
        `📉 Còn trống: ${formatDiskBytes(params.availableBytes)} · Cần tối thiểu: ${formatDiskBytes(maxRequired)}`,
        mergedBlocked.length > 0 ? `⏸️ Đang hoãn tải: ${previewFiles}${extraCount}` : '',
        `ℹ️ Chỉ tạm dừng tải về trên ${cfg.deviceName}; các máy khác vẫn đồng bộ bình thường. Lưu ý Google Drive sẽ tạm giữ bản trung chuyển cho tới khi giải phóng bộ nhớ hoặc rời vùng.`,
      ]
        .filter(Boolean)
        .join('\n');
      await this.telegramService.sendSystemAlert(alertText);
    }

    return alert;
  }

  private async handleLocalWatcherIndexUpdated(evt: IndexUpdatedEvent): Promise<void> {
    const cfg = await this.configService.loadConfig();
    const zoneId = evt.zoneId || cfg.activeZoneId || DEFAULT_ZONE_ID;
    const alert = this.safetyAlerts.get(zoneId);
    if (alert?.kind === 'LOW_DISK_SPACE' && alert.localFolderPath) {
      const freeBytes = await this.getFreeDiskBytes(alert.localFolderPath);
      const neededBytes = alert.requiredBytes ?? this.diskSafetyMarginBytes;
      if (freeBytes !== null && freeBytes >= neededBytes) {
        this.clearSafetyAlert(zoneId);
        this.appendLog(
          'SUCCESS',
          'DISK_SPACE_RECOVERED',
          `💾 Đủ dung lượng trống (${formatDiskBytes(freeBytes)}) cho vùng "${alert.zoneName}" — tự động tiếp tục đồng bộ.`,
        );
      } else if (freeBytes !== null && freeBytes < this.diskMinMetadataBytes) {
        return;
      }
    }
    if (evt.zoneId) {
      await this.syncZone(evt.zoneId, 'LOCAL_WATCHER');
    } else {
      await this.syncNow('LOCAL_WATCHER');
    }
  }

  /**
   * Lấy bản đồ hash baseline của một vùng (chỉ dùng khi đường dẫn thư mục khớp với bản ghi đã lưu).
   * Ưu tiên `zoneBaselines[zoneId]`, fallback sang `baselineHashes` cấp cao nhất để tương thích ngược với state cũ.
   */
  private getZoneBaselineHashes(
    persistedState: PersistedSyncState,
    zoneId: string,
    syncFolderPath: string | null,
  ): Record<string, string> {
    const zoneRecord = persistedState.zoneBaselines?.[zoneId];
    if (
      zoneRecord &&
      zoneRecord.folderPath &&
      syncFolderPath &&
      (zoneRecord.folderPath === syncFolderPath ||
        path.resolve(zoneRecord.folderPath) === path.resolve(syncFolderPath))
    ) {
      return zoneRecord.baselineHashes ?? {};
    }
    if (
      persistedState.folderPath &&
      syncFolderPath &&
      (persistedState.folderPath === syncFolderPath ||
        path.resolve(persistedState.folderPath) === path.resolve(syncFolderPath))
    ) {
      return persistedState.baselineHashes ?? {};
    }
    return {};
  }

  private setSafetyAlert(alert: ZoneSafetyAlert): void {
    const prev = this.safetyAlerts.get(alert.zoneId);
    const changed =
      !prev ||
      prev.kind !== alert.kind ||
      prev.missingCount !== alert.missingCount ||
      prev.addedCount !== alert.addedCount ||
      prev.baselineCount !== alert.baselineCount ||
      prev.availableBytes !== alert.availableBytes ||
      prev.requiredBytes !== alert.requiredBytes ||
      (prev.blockedPaths?.length ?? 0) !== (alert.blockedPaths?.length ?? 0);
    const kindChanged = !prev || prev.kind !== alert.kind;
    this.safetyAlerts.set(alert.zoneId, alert);
    if (kindChanged || (changed && alert.kind !== 'LOW_DISK_SPACE')) {
      this.appendLog('WARN', 'SAFETY_GUARD_PAUSED', `🛡️ ${alert.message}`);
    }
    this.emit('safetyAlertChanged', this.getSafetyAlerts());
  }

  private clearSafetyAlert(zoneId: string): void {
    if (this.safetyAlerts.delete(zoneId)) {
      this.emit('safetyAlertChanged', this.getSafetyAlerts());
    }
  }

  /** Xử lý khi watcher phát hiện thư mục gốc của vùng đột ngột biến mất (chỉ bật cảnh báo nếu vùng đã từng sync). */
  private async handleWatcherFolderMissing(evt: FolderMissingEvent): Promise<void> {
    const cfg = await this.configService.loadConfig();
    const resolvedEvt = path.resolve(evt.folderPath);
    const zones = cfg.zones ?? [];
    const matchedZone =
      (evt.zoneId ? zones.find((z) => z.zoneId === evt.zoneId) : undefined) ??
      zones.find(
        (z) => z.joined && z.localFolderPath && path.resolve(z.localFolderPath) === resolvedEvt,
      );
    const zoneId = matchedZone?.zoneId ?? evt.zoneId ?? (cfg.activeZoneId || DEFAULT_ZONE_ID);
    const zoneName = matchedZone?.zoneName || zoneId;
    const targetPath = matchedZone?.localFolderPath ?? cfg.syncFolderPath ?? resolvedEvt;

    const persistedState = await this.loadSyncState();
    const baselineHashes = this.getZoneBaselineHashes(persistedState, zoneId, targetPath);
    const baselineCount = Object.keys(baselineHashes).length;
    const hasSyncedHistory =
      baselineCount > 0 || (matchedZone?.lastSyncedRevision ?? cfg.lastSyncedRevision ?? 0) > 0;
    if (!hasSyncedHistory) return;

    this.setSafetyAlert({
      zoneId,
      zoneName,
      localFolderPath: matchedZone?.localFolderPath ?? evt.folderPath,
      kind: 'MISSING_LOCAL_FOLDER',
      detectedAt: new Date().toISOString(),
      message: buildZoneSafetyAlertMessage(
        'MISSING_LOCAL_FOLDER',
        zoneName,
        baselineCount,
        baselineCount,
        0,
      ),
      baselineCount,
      missingCount: baselineCount,
      addedCount: 0,
      sampleMissingPaths: Object.keys(baselineHashes).slice(0, 10),
      sampleAddedPaths: [],
    });
  }

  /**
   * Thực hiện một lượt kiểm tra nền cho tất cả các vùng đang tham gia (`joined: true`):
   * - Kiểm tra thư mục cục bộ còn tồn tại không; nếu mất thì kích hoạt `MISSING_LOCAL_FOLDER`, nếu có lại thì tự gỡ alert & gắn lại watcher.
   * - Đọc `list-file.md` trên Cloud (bỏ qua vùng đang có safety alert) và kích hoạt `syncZone` nếu có revision mới,
   *   máy chưa có tên trong `knownDevices`, hoặc còn tác vụ chờ (tải file, `requestUpload`, dọn relay/tombstone).
   */
  public async pollRemoteChangesOnce(): Promise<boolean> {
    // Tránh chạy chồng chéo khi đang có chu kỳ sync hoặc một lượt poll khác chưa xong.
    if (this.isSyncing || this.isPollingBg) return false;
    this.isPollingBg = true;
    let triggered = false;

    try {
      await this.folderWatcher.syncWatchedZones();

      const cfg = await this.configService.loadConfig();
      const targets: Array<{
        zoneId: string;
        zoneName: string;
        localFolderPath: string;
        lastRev: number;
      }> = [];

      const joinedZones = (cfg.zones ?? []).filter((z) => z.joined && z.localFolderPath);
      if (joinedZones.length > 0) {
        for (const z of joinedZones) {
          targets.push({
            zoneId: z.zoneId,
            zoneName: z.zoneName || z.zoneId,
            localFolderPath: z.localFolderPath!,
            lastRev: z.lastSyncedRevision ?? 0,
          });
        }
      } else if (cfg.syncFolderPath) {
        const activeId = cfg.activeZoneId || DEFAULT_ZONE_ID;
        targets.push({
          zoneId: activeId,
          zoneName: DEFAULT_ZONE_NAME,
          localFolderPath: cfg.syncFolderPath,
          lastRev: cfg.lastSyncedRevision ?? 0,
        });
      }

      const persistedState = await this.loadSyncState();
      for (const target of targets) {
        const dirExists = await this.fileIndexer.directoryExists(target.localFolderPath);
        const baselineHashes = this.getZoneBaselineHashes(
          persistedState,
          target.zoneId,
          target.localFolderPath,
        );
        const baselineCount = Object.keys(baselineHashes).length;
        const hasSyncedHistory = baselineCount > 0 || target.lastRev > 0;

        if (!dirExists) {
          if (hasSyncedHistory) {
            this.setSafetyAlert({
              zoneId: target.zoneId,
              zoneName: target.zoneName,
              localFolderPath: target.localFolderPath,
              kind: 'MISSING_LOCAL_FOLDER',
              detectedAt: new Date().toISOString(),
              message: buildZoneSafetyAlertMessage(
                'MISSING_LOCAL_FOLDER',
                target.zoneName,
                baselineCount,
                baselineCount,
                0,
              ),
              baselineCount,
              missingCount: baselineCount,
              addedCount: 0,
              sampleMissingPaths: Object.keys(baselineHashes).slice(0, 10),
              sampleAddedPaths: [],
            });
          }
          continue;
        }

        // Nếu thư mục bị mất trước đó đã được người dùng khôi phục lại, tự động gỡ cảnh báo và gắn lại watcher.
        const existingAlert = this.safetyAlerts.get(target.zoneId);
        if (existingAlert?.kind === 'MISSING_LOCAL_FOLDER') {
          this.clearSafetyAlert(target.zoneId);
          await this.folderWatcher.reattachZoneWatcher(target.zoneId, target.localFolderPath);
        } else if (existingAlert?.kind === 'LOW_DISK_SPACE') {
          // Tự động phục hồi (Auto-Resume) ngay khi bộ nhớ trống đã đạt ngưỡng cần thiết
          const freeBytes = await this.getFreeDiskBytes(target.localFolderPath);
          const neededBytes = existingAlert.requiredBytes ?? this.diskSafetyMarginBytes;
          if (freeBytes !== null && freeBytes >= neededBytes) {
            this.clearSafetyAlert(target.zoneId);
            this.appendLog(
              'SUCCESS',
              'DISK_SPACE_RECOVERED',
              `💾 Đủ dung lượng trống (${formatDiskBytes(freeBytes)}) cho vùng "${target.zoneName}" — tự động tiếp tục đồng bộ.`,
            );
            await this.syncZone(target.zoneId, 'DISK_SPACE_RECOVERED');
            triggered = true;
            continue;
          }
        }
      }

      const cloudReady = await this.cloudProvider.isReady();
      if (!cloudReady) return false;

      // Định kỳ làm mới danh sách vùng & thành viên từ zones-registry.json để UI tự cập nhật khi có máy mới tham gia
      if (
        this.cloudProvider.readZonesRegistry &&
        Date.now() - this.lastRegistryRefreshAt >= 30_000
      ) {
        try {
          const reg = await this.cloudProvider.readZonesRegistry();
          this.lastRegistryRefreshAt = Date.now();
          await this.mergeRemoteZonesMetadataIntoLocalConfig(reg);
        } catch {
          // Bỏ qua lỗi đọc registry tạm thời
        }
      }

      const freshCfg = await this.configService.loadConfig();
      const isLanOnlyNoPeers =
        (freshCfg.transferMode ?? 'AUTO') === 'LAN_ONLY' && this.reachableLanPeers.length === 0;

      for (const target of targets) {
        // Không tự động sync các vùng đang bị tạm dừng bởi Safety Guard để chờ người dùng chọn hướng xử lý.
        if (this.safetyAlerts.has(target.zoneId)) {
          continue;
        }
        const remoteDoc = await this.cloudProvider.readRemoteListFile(target.zoneId);
        if (!remoteDoc) continue;

        const knownList = remoteDoc.knownDevices ?? [];
        const missingSelfInKnown = !knownList.includes(freshCfg.deviceName);
        const revChanged = remoteDoc.revision > target.lastRev;
        // Cần sync nếu còn entry chưa ack máy này, có máy khác yêu cầu đẩy lại (@NEED_UPLOAD),
        // hoặc mọi thiết bị đã nhận đủ để dọn file tạm trên Drive / dòng DELETED.
        const hasPendingForSelf = remoteDoc.entries.some((e) => {
          const synced = e.syncedDevices ?? [e.updatedBy];
          if (!synced.includes(freshCfg.deviceName)) return true;
          if (e.requestUpload) return true;
          if (
            knownList.length >= 2 &&
            knownList.every((d) => synced.includes(d)) &&
            (e.status === 'DELETED' || (e.driveFileId && e.driveFileId !== '-'))
          ) {
            return true;
          }
          return false;
        });

        // Tránh spam vòng lặp poll mỗi 15 giây khi đang ở chế độ LAN_ONLY mà chưa có peer nào online
        const lastSkippedAt = this.lanOnlyLastSkippedAt.get(target.zoneId) ?? 0;
        if (
          isLanOnlyNoPeers &&
          !revChanged &&
          !missingSelfInKnown &&
          Date.now() - lastSkippedAt < 60_000
        ) {
          continue;
        }

        if (revChanged || missingSelfInKnown || hasPendingForSelf) {
          await this.syncZone(target.zoneId, 'BACKGROUND_POLL');
          triggered = true;
        }
      }

      return triggered;
    } catch {
      return false;
    } finally {
      this.isPollingBg = false;
    }
  }

  public getLogs(): SyncLogEntry[] {
    return [...this.logs];
  }

  /** Cập nhật cổng HTTP thực tế đang lắng nghe để công bố địa chỉ LAN chính xác */
  public setListeningPort(port: number): void {
    if (Number.isFinite(port) && port > 0) {
      this.listeningPort = port;
    }
  }

  /** Ghi đè danh sách endpoint LAN cục bộ (dùng cho unit/integration test) */
  public setLanEndpointsForTesting(endpoints: string[] | null): void {
    this.customLanEndpoints = endpoints;
    this.lanProbeCacheAt = 0;
  }

  /** Điều chỉnh idle timeout truyền LAN (chủ yếu dùng trong kiểm thử tự động) */
  public setLanIdleTimeoutMsForTesting(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) {
      this.lanIdleTimeoutMs = ms;
    }
  }

  /** Xóa cache probe LAN để lần kiểm tra tiếp theo quét lại mạng ngay */
  public invalidateLanProbeCache(): void {
    this.lanProbeCacheAt = 0;
  }

  /** Kiểm tra một vùng có đang bị tạm dừng bởi Safety Guard hay không */
  public hasSafetyAlert(zoneId: string): boolean {
    return this.safetyAlerts.has(zoneId);
  }

  /** Tuần tự hóa mọi thao tác đọc-sửa-ghi `sync-state.json` để chống lost update khi nhận file LAN đồng thời */
  private enqueueStateWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.stateWriteChain.then(fn, fn);
    this.stateWriteChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Lấy SHA-256 baseline gần nhất của 1 file trong vùng (phục vụ kiểm tra xung đột trước khi ghi đè qua LAN) */
  public async getZoneBaselineHash(
    zoneId: string,
    folderPath: string,
    relativePath: string,
  ): Promise<string | null> {
    const pending = this.pendingLanBaselines.get(zoneId)?.[relativePath];
    if (pending) return pending;
    const persisted = await this.loadSyncState();
    const hashes = this.getZoneBaselineHashes(persisted, zoneId, folderPath);
    return hashes[relativePath] ?? null;
  }

  /** Trả về danh sách URL LAN hiện tại của máy này */
  public getLocalLanEndpoints(): string[] {
    return getLocalLanEndpoints(this.listeningPort, this.customLanEndpoints ?? undefined);
  }

  /**
   * Đảm bảo máy có `lanAuthSecret` dùng chung trong cùng tài khoản Google Drive.
   * Ưu tiên đọc từ `zones-registry.json`, nếu chưa có mới sinh khóa 32-byte ngẫu nhiên.
   */
  public async ensureLanAuthSecret(): Promise<string> {
    const cfg = await this.configService.loadConfig();
    if (cfg.lanAuthSecret) {
      return cfg.lanAuthSecret;
    }

    if ((await this.cloudProvider.isReady()) && this.cloudProvider.readZonesRegistry) {
      try {
        const reg = await this.cloudProvider.readZonesRegistry();
        if (reg.lanAuthSecret) {
          await this.configService.saveConfig({ lanAuthSecret: reg.lanAuthSecret });
          return reg.lanAuthSecret;
        }
      } catch {
        // Bỏ qua lỗi đọc registry tạm thời
      }
    }

    const generated = crypto.randomBytes(32).toString('hex');
    await this.configService.saveConfig({ lanAuthSecret: generated });
    return generated;
  }

  /** Trả về ảnh chụp trạng thái kênh truyền tải (LAN / Google Drive) hiện tại */
  public async getTransferStatus(): Promise<TransferRuntimeStatus> {
    const cfg = await this.configService.loadConfig();
    return {
      preferredMode: cfg.transferMode ?? 'AUTO',
      activeTransport: this.activeTransport,
      localEndpoints: this.getLocalLanEndpoints(),
      reachablePeers: [...this.reachableLanPeers],
      lastCheckedAt: this.lastLanCheckedAt,
      lastMessage: this.lastTransferMessage,
    };
  }

  /** Cập nhật ngay trạng thái khi người dùng đổi chế độ truyền tải trong Cài đặt */
  public async onTransferModeChanged(mode: TransferModePreference): Promise<TransferRuntimeStatus> {
    if (mode === 'CLOUD_ONLY') {
      this.reachableLanPeers = [];
      this.activeTransport = 'CLOUD';
      this.lastLanCheckedAt = new Date().toISOString();
      this.lastTransferMessage = 'Chế độ thủ công: Chỉ dùng Google Drive.';
      const status = await this.getTransferStatus();
      this.emit('transferStatusChanged', status);
      return status;
    }
    return this.probeLanPeersNow();
  }

  /** Chủ động dò lại các thiết bị cùng mạng LAN và phát sự kiện cập nhật ra UI */
  public async probeLanPeersNow(): Promise<TransferRuntimeStatus> {
    const cfg = await this.configService.loadConfig();
    this.invalidateLanProbeCache();
    await this.syncLanRegistryAndProbe(cfg.transferMode ?? 'AUTO', { force: true });
    return this.getTransferStatus();
  }

  /**
   * Ghi nhận file vừa nhận trực tiếp qua LAN HTTP vào `sync-state.json` và nhật ký hoạt động,
   * giúp máy nhận nhận diện đúng baseline để tránh xung đột ở lần đồng bộ kế tiếp.
   */
  public async recordLanReceivedFile(
    zoneId: string,
    folderPath: string,
    relativePath: string,
    sha256: string,
    _size: number,
    _modifiedAt: string,
    updatedBy: string,
  ): Promise<void> {
    const zonePending = this.pendingLanBaselines.get(zoneId) ?? {};
    zonePending[relativePath] = sha256;
    this.pendingLanBaselines.set(zoneId, zonePending);

    await this.enqueueStateWrite(async () => {
      const persisted = await this.loadSyncState();
      const prevZone = persisted.zoneBaselines?.[zoneId];
      const nextZoneHashes = {
        ...(prevZone?.baselineHashes ?? {}),
        [relativePath]: sha256,
      };
      const nowIso = new Date().toISOString();
      const cfg = await this.configService.loadConfig();
      const isActive = (cfg.activeZoneId || DEFAULT_ZONE_ID) === zoneId;

      await this.saveSyncState({
        folderPath: isActive ? folderPath : persisted.folderPath,
        baselineHashes: isActive
          ? { ...(persisted.baselineHashes ?? {}), [relativePath]: sha256 }
          : persisted.baselineHashes,
        lastSyncedAt: nowIso,
        zoneBaselines: {
          ...(persisted.zoneBaselines ?? {}),
          [zoneId]: {
            folderPath,
            baselineHashes: nextZoneHashes,
            lastSyncedAt: nowIso,
          },
        },
      });
    });

    this.appendLog(
      'INFO',
      'LAN_RECEIVED',
      `⚡ Nhận trực tiếp qua mạng LAN "${relativePath}" từ ${updatedBy}.`,
    );
  }

  /**
   * Hợp nhất metadata vùng (tên vùng, mô tả, danh sách `memberDevices`, `deleteVotes`, vùng mới/đã xóa)
   * từ `zones-registry.json` vào cấu hình cục bộ và phát sự kiện `zonesUpdated` khi có thay đổi.
   */
  private async mergeRemoteZonesMetadataIntoLocalConfig(
    reg: ZonesRegistryDocument,
  ): Promise<boolean> {
    const cfg = await this.configService.loadConfig();
    const localMap = new Map<string, LocalZoneBinding>();
    for (const z of cfg.zones ?? []) {
      localMap.set(z.zoneId, { ...z });
    }

    let changed = false;
    const remoteIds = new Set(reg.zones.map((rz) => rz.zoneId));
    const hasRemoteRegistry = reg.updatedAt !== new Date(0).toISOString();

    for (const rz of reg.zones) {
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
            memberDevices: rz.memberDevices,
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
          memberDevices: rz.memberDevices,
          deleteVotes: rz.deleteVotes ?? [],
        });
      }
    }

    let nextActiveZoneId = cfg.activeZoneId;
    let nextSyncFolderPath = cfg.syncFolderPath;
    let activeRemoved = false;
    if (hasRemoteRegistry) {
      for (const zId of [...localMap.keys()]) {
        if (zId !== DEFAULT_ZONE_ID && !remoteIds.has(zId)) {
          localMap.delete(zId);
          this.clearSafetyAlert(zId);
          changed = true;
          if (nextActiveZoneId === zId) {
            activeRemoved = true;
          }
        }
      }
    }

    if (!changed) {
      return false;
    }

    const mergedZones = [...localMap.values()];
    if (activeRemoved) {
      const fallback = mergedZones.find((z) => z.joined && z.localFolderPath);
      nextActiveZoneId = fallback?.zoneId ?? DEFAULT_ZONE_ID;
      nextSyncFolderPath = fallback?.localFolderPath ?? null;
    }

    await this.configService.saveConfig({
      activeZoneId: nextActiveZoneId,
      syncFolderPath: nextSyncFolderPath,
      zones: mergedZones,
    });
    if (activeRemoved) {
      await this.folderWatcher.syncWatchedZones();
    }
    this.emit('zonesUpdated', mergedZones);
    return true;
  }

  /**
   * Đồng bộ `lanAuthSecret` & địa chỉ LAN của máy này lên `zones-registry.json`,
   * sau đó probe song song các máy khác để xác định peer nào đang cùng mạng LAN (có cache TTL 20s).
   */
  private async syncLanRegistryAndProbe(
    preferredMode: TransferModePreference,
    options?: { force?: boolean },
  ): Promise<{ peers: ReachableLanPeer[]; lanAuthSecret: string | null }> {
    const cfg = await this.configService.loadConfig();

    if (
      !options?.force &&
      preferredMode !== 'CLOUD_ONLY' &&
      this.lanProbeCacheAt > 0 &&
      this.reachableLanPeers.length > 0 &&
      Date.now() - this.lanProbeCacheAt < this.lanProbeCacheTtlMs
    ) {
      return {
        peers: [...this.reachableLanPeers],
        lanAuthSecret: cfg.lanAuthSecret ?? null,
      };
    }

    const localEndpoints = this.getLocalLanEndpoints();
    const joinedZoneIds = Array.from(
      new Set([
        ...(cfg.zones ?? []).filter((z) => z.joined && z.localFolderPath).map((z) => z.zoneId),
        ...(cfg.syncFolderPath && (cfg.zones ?? []).length === 0 ? [DEFAULT_ZONE_ID] : []),
      ]),
    ).sort((a, b) => a.localeCompare(b));

    let lanAuthSecret = cfg.lanAuthSecret ?? null;
    let registryPeers: LanPeerInfo[] = [];

    if ((await this.cloudProvider.isReady()) && this.cloudProvider.readZonesRegistry) {
      try {
        const reg = await this.cloudProvider.readZonesRegistry();
        this.lastRegistryRefreshAt = Date.now();
        await this.mergeRemoteZonesMetadataIntoLocalConfig(reg);
        let regChanged = false;

        if (reg.lanAuthSecret) {
          if (reg.lanAuthSecret !== lanAuthSecret) {
            lanAuthSecret = reg.lanAuthSecret;
            await this.configService.saveConfig({ lanAuthSecret });
          }
        } else {
          if (!lanAuthSecret) {
            lanAuthSecret = crypto.randomBytes(32).toString('hex');
            await this.configService.saveConfig({ lanAuthSecret });
          }
          reg.lanAuthSecret = lanAuthSecret;
          regChanged = true;
        }

        const existingPeers = Array.isArray(reg.lanPeers) ? [...reg.lanPeers] : [];
        if (localEndpoints.length > 0) {
          const idx = existingPeers.findIndex((p) => p.deviceName === cfg.deviceName);
          const nowIso = new Date().toISOString();
          const prev = idx >= 0 ? existingPeers[idx] : null;
          const endpointsSame =
            prev &&
            prev.endpoints.length === localEndpoints.length &&
            prev.endpoints.every((ep, i) => ep === localEndpoints[i]);
          const zonesSame =
            prev &&
            prev.zoneIds.length === joinedZoneIds.length &&
            prev.zoneIds.every((z, i) => z === joinedZoneIds[i]);
          const isStale = !prev || Date.now() - Date.parse(prev.updatedAt || '0') > 5 * 60 * 1000;

          if (!endpointsSame || !zonesSame || isStale) {
            const nextSelf: LanPeerInfo = {
              deviceName: cfg.deviceName,
              endpoints: localEndpoints,
              zoneIds: joinedZoneIds,
              updatedAt: nowIso,
            };
            if (idx >= 0) {
              existingPeers[idx] = nextSelf;
            } else {
              existingPeers.push(nextSelf);
            }
            reg.lanPeers = existingPeers;
            regChanged = true;
          }
        }

        registryPeers = reg.lanPeers ?? existingPeers;
        if (regChanged && this.cloudProvider.writeZonesRegistry) {
          reg.updatedAt = new Date().toISOString();
          await this.cloudProvider.writeZonesRegistry(reg);
        }
      } catch {
        // Bỏ qua lỗi mạng khi đọc/ghi registry
      }
    }

    const nowCheckedIso = new Date().toISOString();
    if (preferredMode === 'CLOUD_ONLY') {
      this.reachableLanPeers = [];
      this.lastLanCheckedAt = nowCheckedIso;
      this.lanProbeCacheAt = Date.now();
      this.activeTransport = 'CLOUD';
      this.lastTransferMessage = 'Chế độ thủ công: Chỉ dùng Google Drive.';
      this.emit('transferStatusChanged', await this.getTransferStatus());
      return { peers: [], lanAuthSecret };
    }

    const reachable = await probeLanPeers({
      selfDeviceName: cfg.deviceName,
      peers: registryPeers,
      lanAuthSecret,
      timeoutMs: 700,
    });

    this.reachableLanPeers = reachable;
    this.lastLanCheckedAt = nowCheckedIso;
    this.lanProbeCacheAt = Date.now();

    if (reachable.length > 0) {
      this.activeTransport = 'LAN';
      this.lastTransferMessage = `Phát hiện ${reachable.length} thiết bị cùng mạng LAN (${reachable
        .map((p) => `${p.deviceName} ${p.latencyMs}ms`)
        .join(', ')}).`;
    } else if (preferredMode === 'LAN_ONLY') {
      this.activeTransport = 'IDLE';
      this.lastTransferMessage = 'Chế độ Chỉ mạng LAN: chưa phát hiện thiết bị nào cùng mạng nội bộ.';
    } else {
      this.activeTransport = 'CLOUD';
      this.lastTransferMessage = 'Không thấy thiết bị cùng mạng LAN — tự động dùng Google Drive.';
    }

    this.emit('transferStatusChanged', await this.getTransferStatus());
    return { peers: reachable, lanAuthSecret };
  }

  public async getStatus(): Promise<SyncStatusSnapshot> {
    const cfg = await this.configService.loadConfig();
    const cloudReady = await this.cloudProvider.isReady();
    const transfer = await this.getTransferStatus();
    return {
      isSyncing: this.isSyncing,
      cloudReady,
      lastSyncedAt: this.lastSyncedAt,
      lastSyncedRevision: cfg.lastSyncedRevision,
      lastError: this.lastError,
      lastSummary: this.lastSummary,
      progress: this.currentProgress,
      safetyAlerts: this.getSafetyAlerts(),
      transfer,
    };
  }

  private emitProgressSnapshot(progress: SyncProgress): void {
    this.currentProgress = progress;
    this.emit('syncProgress', progress);
  }

  private setProgress(
    phase: SyncProgressPhase,
    current = 0,
    total = 0,
    currentPath?: string | null,
    message?: string,
  ): void {
    const percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
    this.emitProgressSnapshot({ phase, current, total, currentPath, message, percent });
  }

  private clearProgress(): void {
    if (this.currentProgress) {
      this.currentProgress = null;
      this.emit('syncProgress', null);
    }
  }

  /** Chạy tập tác vụ bất đồng bộ với worker pool giới hạn `concurrency` để tránh quá tải I/O và Drive API. */
  private async runWithConcurrency<T>(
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

  private async handleFolderSwitched(evt: FolderChangedEvent): Promise<void> {
    if (this.suppressFolderSwitchEvent) {
      return;
    }
    if (evt.mode === 'POINT_ONLY') {
      await this.saveSyncState({
        folderPath: evt.newPath,
        baselineHashes: {},
        lastSyncedAt: this.lastSyncedAt,
      });
      await this.configService.saveConfig({ lastSyncedRevision: 0 });
    } else {
      const prevState = await this.loadSyncState();
      await this.saveSyncState({
        folderPath: evt.newPath,
        baselineHashes: prevState.baselineHashes,
        lastSyncedAt: prevState.lastSyncedAt,
      });
    }

    this.appendLog(
      'INFO',
      'FOLDER_SWITCH',
      `Đã chuyển thư mục đồng bộ sang "${evt.newPath}" (Chế độ: ${evt.mode}).`,
    );

    await this.syncNow('FOLDER_SWITCH');
  }

  private async handleTelegramTrigger(evt: TelegramRemoteTriggerEvent): Promise<void> {
    const cfg = await this.configService.loadConfig();
    if (evt.revision > cfg.lastSyncedRevision) {
      this.appendLog(
        'INFO',
        'TELEGRAM_TRIGGER',
        `Nhận tín hiệu thay đổi từ "${evt.updatedBy}" (Rev #${evt.revision}). Bắt đầu đồng bộ...`,
      );
      await this.syncNow(`TELEGRAM_FROM_${evt.updatedBy}`);
    }
  }

  /** Khởi chạy đồng bộ thủ công hoặc theo sự kiện cho vùng active và các vùng khác đã tham gia. */
  public async syncNow(reason = 'MANUAL'): Promise<SyncRunSummary | null> {
    if (this.isSyncing) {
      // Ghi nhận lý do mới nhất để chạy tiếp một lượt ngay sau khi chu kỳ hiện tại hoàn tất.
      this.pendingSyncReason = reason;
      return this.lastSummary;
    }

    const cfg = await this.configService.loadConfig();
    const activeZoneId = cfg.activeZoneId || DEFAULT_ZONE_ID;
    const joinedZones = (cfg.zones ?? []).filter((z) => z.joined && z.localFolderPath);

    if (!cfg.syncFolderPath && joinedZones.length === 0) {
      return null;
    }

    const cloudReady = await this.cloudProvider.isReady();
    if (!cloudReady) {
      return null;
    }

    this.isSyncing = true;
    this.lastError = null;
    this.setProgress('PREPARING', 0, 0, null, 'Chuẩn bị đồng bộ...');
    this.emit('syncStarted', { reason });

    try {
      let primarySummary: SyncRunSummary | null = null;
      if (cfg.syncFolderPath) {
        primarySummary = await this.performSyncCycle(
          cfg.syncFolderPath,
          cfg.deviceName,
          reason,
          activeZoneId,
        );
      }

      // Sync any other joined zones
      for (const z of joinedZones) {
        if (z.zoneId !== activeZoneId && z.localFolderPath) {
          const zSummary = await this.performSyncCycle(
            z.localFolderPath,
            cfg.deviceName,
            `${reason}_ZONE_${z.zoneId}`,
            z.zoneId,
          );
          if (!primarySummary) {
            primarySummary = zSummary;
          }
        }
      }

      if (primarySummary) {
        this.lastSummary = primarySummary;
        this.lastSyncedAt = primarySummary.completedAt;
        this.emit('syncCompleted', primarySummary);
      }
      return primarySummary;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.appendLog('ERROR', 'SYNC_FAILED', `Lỗi đồng bộ (${reason}): ${msg}`);
      this.emit('syncError', { reason, error: msg });
      throw err;
    } finally {
      this.isSyncing = false;
      this.clearProgress();
      if (this.pendingSyncReason) {
        const nextReason = this.pendingSyncReason;
        this.pendingSyncReason = null;
        void this.syncNow(nextReason).catch(() => undefined);
      }
    }
  }

  /**
   * Khám phá và hợp nhất danh sách vùng giữa `zones-registry.json` trên Cloud với cấu hình cục bộ:
   * - Tự động đăng ký vùng mặc định lên registry nếu máy đã cấu hình nhưng Cloud chưa có.
   * - Gỡ khỏi danh sách cục bộ những vùng non-default đã bị xóa trên Cloud do đạt đồng thuận >= 2/3.
   */
  public async discoverZones(): Promise<LocalZoneBinding[]> {
    const cfg = await this.configService.loadConfig();
    const localMap = new Map<string, LocalZoneBinding>();
    for (const z of cfg.zones ?? []) {
      localMap.set(z.zoneId, { ...z });
    }

    const cloudReady = await this.cloudProvider.isReady();
    let nextActiveZoneId = cfg.activeZoneId;
    let nextSyncFolderPath = cfg.syncFolderPath;
    let activeChanged = false;

    if (cloudReady && this.cloudProvider.readZonesRegistry) {
      try {
        const reg = await this.cloudProvider.readZonesRegistry();
        let registryChanged = false;

        // If default zone is locally configured but not yet in remote registry, register it
        if (
          localMap.has(DEFAULT_ZONE_ID) &&
          !reg.zones.some((rz) => rz.zoneId === DEFAULT_ZONE_ID)
        ) {
          const defLocal = localMap.get(DEFAULT_ZONE_ID)!;
          const folderId = this.cloudProvider.ensureZoneFolder
            ? await this.cloudProvider.ensureZoneFolder(DEFAULT_ZONE_ID, DEFAULT_ZONE_NAME)
            : defLocal.driveFolderId || 'default';
          reg.zones.push({
            zoneId: DEFAULT_ZONE_ID,
            zoneName: defLocal.zoneName || DEFAULT_ZONE_NAME,
            driveFolderId: folderId,
            listFileDriveId: defLocal.listFileDriveId,
            createdAt: new Date().toISOString(),
            createdBy: cfg.deviceName,
            memberDevices: Array.from(new Set([...(defLocal.memberDevices ?? []), cfg.deviceName])),
            deleteVotes: [],
          });
          registryChanged = true;
        }

        const remoteIds = new Set(reg.zones.map((rz) => rz.zoneId));
        const hasRemoteRegistry = reg.updatedAt !== new Date(0).toISOString();

        for (const rz of reg.zones) {
          const existingLocal = localMap.get(rz.zoneId);
          if (existingLocal) {
            localMap.set(rz.zoneId, {
              ...existingLocal,
              zoneName: rz.zoneName || existingLocal.zoneName,
              description: rz.description ?? existingLocal.description,
              driveFolderId: rz.driveFolderId || existingLocal.driveFolderId,
              listFileDriveId: rz.listFileDriveId ?? existingLocal.listFileDriveId,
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

        // Nếu registry trên Cloud đã tồn tại nhưng không còn vùng non-default nào đó -> vùng đã bị >=2/3 thành viên xóa
        if (hasRemoteRegistry) {
          for (const zId of [...localMap.keys()]) {
            if (zId !== DEFAULT_ZONE_ID && !remoteIds.has(zId)) {
              localMap.delete(zId);
              this.clearSafetyAlert(zId);
              if (nextActiveZoneId === zId) {
                activeChanged = true;
              }
            }
          }
        }

        if (registryChanged && this.cloudProvider.writeZonesRegistry) {
          reg.updatedAt = new Date().toISOString();
          await this.cloudProvider.writeZonesRegistry(reg);
        }
      } catch {
        // Ignore cloud discovery errors when offline
      }
    }

    const mergedZones = [...localMap.values()];
    if (activeChanged) {
      const fallback = mergedZones.find((z) => z.joined && z.localFolderPath);
      nextActiveZoneId = fallback?.zoneId ?? DEFAULT_ZONE_ID;
      nextSyncFolderPath = fallback?.localFolderPath ?? null;
    }

    await this.configService.saveConfig({
      activeZoneId: nextActiveZoneId,
      syncFolderPath: nextSyncFolderPath,
      zones: mergedZones,
    });
    if (activeChanged) {
      await this.folderWatcher.syncWatchedZones();
    }
    return mergedZones;
  }

  /** Ngăn không cho hai vùng đồng bộ cùng trỏ vào một thư mục vật lý để tránh ghi đè `list-file.md` của nhau. */
  private assertFolderNotBoundToOtherZone(
    rawPath: string,
    strategy: ExistingDataStrategy | undefined,
    targetZoneId: string,
    zones: LocalZoneBinding[],
  ): void {
    const rawResolved = path.resolve(rawPath);
    const effectivePath =
      strategy === 'CREATE_SUBFOLDER' ? path.join(rawResolved, 'FolderSync') : rawResolved;
    const conflict = zones.find(
      (z) =>
        z.zoneId !== targetZoneId &&
        z.joined &&
        z.localFolderPath &&
        path.resolve(z.localFolderPath) === effectivePath,
    );
    if (conflict) {
      throw new Error(
        `Thư mục "${effectivePath}" đang được sử dụng bởi vùng "${conflict.zoneName}" (${conflict.zoneId}). Vui lòng chọn thư mục khác để tránh ghi đè list-file.md.`,
      );
    }
  }

  /** Tạo vùng đồng bộ mới, chuẩn bị thư mục cục bộ/Drive, đăng ký lên `zones-registry.json` và chạy sync lần đầu. */
  public async createZone(params: {
    zoneName: string;
    description?: string;
    localFolderPath: string;
    existingDataStrategy?: ExistingDataStrategy;
  }): Promise<LocalZoneBinding> {
    const cfg = await this.configService.loadConfig();
    const baseSlug = slugifyZoneId(params.zoneName);
    const existingIds = new Set((cfg.zones ?? []).map((z) => z.zoneId));
    const zoneId = existingIds.has(baseSlug) ? `${baseSlug}-${Date.now().toString(36)}` : baseSlug;

    this.assertFolderNotBoundToOtherZone(
      params.localFolderPath,
      params.existingDataStrategy,
      zoneId,
      cfg.zones ?? [],
    );

    // Switch/prepare local folder with existing data protection strategy
    this.suppressFolderSwitchEvent = true;
    let finalLocalPath = params.localFolderPath;
    let newBinding: LocalZoneBinding;
    let cloudReady = false;
    try {
      const switchRes = await this.folderService.switchSyncFolder(
        params.localFolderPath,
        'POINT_ONLY',
        params.existingDataStrategy ?? 'MERGE_ALL',
        { skipConfigSave: true },
      );
      finalLocalPath = switchRes.newPath;

      let driveFolderId = `folder_${zoneId}`;
      cloudReady = await this.cloudProvider.isReady();
      if (cloudReady && this.cloudProvider.ensureZoneFolder) {
        driveFolderId = await this.cloudProvider.ensureZoneFolder(zoneId, params.zoneName);
      }

      newBinding = {
        zoneId,
        zoneName: params.zoneName.trim() || zoneId,
        description: params.description?.trim() || undefined,
        joined: true,
        localFolderPath: finalLocalPath,
        driveFolderId,
        listFileDriveId: null,
        lastSyncedRevision: 0,
        lastSyncedAt: null,
        memberDevices: [cfg.deviceName],
      };

      const refreshedCfg = await this.configService.loadConfig();
      const nextZones = [
        ...(refreshedCfg.zones ?? []).filter((z) => z.zoneId !== zoneId),
        newBinding,
      ];
      await this.configService.saveConfig({
        activeZoneId: zoneId,
        syncFolderPath: finalLocalPath,
        lastSyncedRevision: 0,
        zones: nextZones,
      });

      if (
        cloudReady &&
        this.cloudProvider.readZonesRegistry &&
        this.cloudProvider.writeZonesRegistry
      ) {
        const reg = await this.cloudProvider.readZonesRegistry();
        const filtered = reg.zones.filter((z) => z.zoneId !== zoneId);
        const meta: SyncZoneMetadata = {
          zoneId,
          zoneName: newBinding.zoneName,
          description: newBinding.description,
          driveFolderId,
          listFileDriveId: null,
          createdAt: new Date().toISOString(),
          createdBy: cfg.deviceName,
          memberDevices: [cfg.deviceName],
        };
        await this.cloudProvider.writeZonesRegistry({
          updatedAt: new Date().toISOString(),
          zones: [...filtered, meta],
        });
      }

      this.appendLog(
        'SUCCESS',
        'ZONE_CREATED',
        `✨ Đã tạo vùng đồng bộ mới "${newBinding.zoneName}" (${zoneId}) tại "${finalLocalPath}".`,
      );

      await this.folderWatcher.switchWatchedFolder(finalLocalPath);
      await this.folderWatcher.switchWatchedFolder(finalLocalPath);
      await this.folderWatcher.syncWatchedZones();
    } finally {
      this.suppressFolderSwitchEvent = false;
    }

    if (cloudReady) {
      await this.syncZone(zoneId, 'ZONE_CREATED');
    }

    const latestCfg = await this.configService.loadConfig();
    return latestCfg.zones?.find((z) => z.zoneId === zoneId) ?? newBinding;
  }

  /** Tham gia một vùng đã có trên Cloud, gắn vào thư mục cục bộ và cập nhật `memberDevices` lên registry. */
  public async joinZone(params: {
    zoneId: string;
    localFolderPath: string;
    existingDataStrategy?: ExistingDataStrategy;
  }): Promise<LocalZoneBinding> {
    await this.discoverZones();
    const cfg = await this.configService.loadConfig();
    const existing = (cfg.zones ?? []).find((z) => z.zoneId === params.zoneId);

    this.assertFolderNotBoundToOtherZone(
      params.localFolderPath,
      params.existingDataStrategy,
      params.zoneId,
      cfg.zones ?? [],
    );

    this.suppressFolderSwitchEvent = true;
    let joinedBinding: LocalZoneBinding;
    let cloudReady = false;
    try {
      const switchRes = await this.folderService.switchSyncFolder(
        params.localFolderPath,
        'POINT_ONLY',
        params.existingDataStrategy ?? 'MERGE_ALL',
        { skipConfigSave: true },
      );
      const finalLocalPath = switchRes.newPath;

      const updatedMembers = Array.from(
        new Set([...(existing?.memberDevices ?? []), cfg.deviceName]),
      );

      joinedBinding = {
        zoneId: params.zoneId,
        zoneName: existing?.zoneName || params.zoneId,
        description: existing?.description,
        joined: true,
        localFolderPath: finalLocalPath,
        driveFolderId: existing?.driveFolderId ?? null,
        listFileDriveId: existing?.listFileDriveId ?? null,
        lastSyncedRevision: 0,
        lastSyncedAt: null,
        memberDevices: updatedMembers,
      };

      const nextZones = [
        ...(cfg.zones ?? []).filter((z) => z.zoneId !== params.zoneId),
        joinedBinding,
      ];
      await this.configService.saveConfig({
        activeZoneId: params.zoneId,
        syncFolderPath: finalLocalPath,
        lastSyncedRevision: 0,
        zones: nextZones,
      });

      cloudReady = await this.cloudProvider.isReady();
      if (
        cloudReady &&
        this.cloudProvider.readZonesRegistry &&
        this.cloudProvider.writeZonesRegistry
      ) {
        const reg = await this.cloudProvider.readZonesRegistry();
        const idx = reg.zones.findIndex((z) => z.zoneId === params.zoneId);
        if (idx >= 0) {
          reg.zones[idx].memberDevices = Array.from(
            new Set([...reg.zones[idx].memberDevices, cfg.deviceName]),
          );
          reg.updatedAt = new Date().toISOString();
          await this.cloudProvider.writeZonesRegistry(reg);
        }
      }

      this.appendLog(
        'SUCCESS',
        'ZONE_JOINED',
        `🤝 Đã tham gia vùng đồng bộ "${joinedBinding.zoneName}" (${params.zoneId}) -> "${finalLocalPath}".`,
      );

      await this.folderWatcher.switchWatchedFolder(finalLocalPath);
      await this.folderWatcher.syncWatchedZones();
    } finally {
      this.suppressFolderSwitchEvent = false;
    }

    if (cloudReady) {
      await this.syncZone(params.zoneId, 'ZONE_JOINED');
    }

    const latestCfg = await this.configService.loadConfig();
    return latestCfg.zones?.find((z) => z.zoneId === params.zoneId) ?? joinedBinding;
  }

  /**
   * Dọn sẵn các file tạm trên Cloud (`driveFileId !== '-'`) và các dòng tombstone `DELETED`
   * khi mọi thiết bị còn lại trong `knownDevices` (>= 2) đều đã đồng bộ xong.
   * Dùng ngay sau khi thiết bị rời vùng hoặc bị gỡ khỏi vùng để giải phóng dung lượng Cloud kịp thời.
   */
  private async purgeReadyEntriesOnCloud(doc: ListFileDocument): Promise<{
    doc: ListFileDocument;
    purgedRelayCount: number;
    purgedTombstoneCount: number;
  }> {
    const known = doc.knownDevices ?? [];
    if (known.length < 2) {
      return { doc, purgedRelayCount: 0, purgedTombstoneCount: 0 };
    }

    let purgedRelayCount = 0;
    let purgedTombstoneCount = 0;
    const nextEntries: FileIndexEntry[] = [];

    for (const entry of doc.entries) {
      const syncedList = entry.syncedDevices ?? [entry.updatedBy];
      const allKnownSynced = known.every((dev) => syncedList.includes(dev));

      if (!allKnownSynced) {
        nextEntries.push(entry);
        continue;
      }

      if (entry.status === 'DELETED') {
        purgedTombstoneCount += 1;
        continue;
      }

      if (
        entry.status === 'ACTIVE' &&
        entry.driveFileId &&
        entry.driveFileId !== '-' &&
        !entry.requestUpload
      ) {
        await this.cloudProvider.deleteRemoteFile(entry.driveFileId).catch(() => undefined);
        nextEntries.push({
          ...entry,
          driveFileId: '-',
          syncedDevices: syncedList,
          requestUpload: false,
        });
        purgedRelayCount += 1;
        continue;
      }

      nextEntries.push(entry);
    }

    const updatedAt =
      purgedRelayCount + purgedTombstoneCount > 0 ? new Date().toISOString() : doc.lastUpdatedAt;

    return {
      doc: {
        ...doc,
        lastUpdatedAt: updatedAt,
        entries: nextEntries,
      },
      purgedRelayCount,
      purgedTombstoneCount,
    };
  }

  /**
   * Rời khỏi một vùng đồng bộ: gỡ tên thiết bị khỏi `memberDevices`, `deleteVotes` và `knownDevices`.
   * Nếu việc rút bớt thành viên làm số phiếu xóa hiện có đạt ngưỡng đồng thuận >= 2/3, tự động xóa vùng trên Cloud.
   */
  public async leaveZone(zoneId: string): Promise<LocalZoneBinding[]> {
    const cfg = await this.configService.loadConfig();
    let zones = [...(cfg.zones ?? [])];
    const idx = zones.findIndex((z) => z.zoneId === zoneId);
    if (idx >= 0) {
      zones[idx] = {
        ...zones[idx],
        joined: false,
        memberDevices: (zones[idx].memberDevices ?? []).filter((d) => d !== cfg.deviceName),
        deleteVotes: (zones[idx].deleteVotes ?? []).filter((d) => d !== cfg.deviceName),
      };
    }

    // Remove this device from remote zones-registry.json and remote list-file.md knownDevices
    const cloudReady = await this.cloudProvider.isReady();
    let zoneDeletedByQuorum = false;
    if (cloudReady) {
      let regAfterUpdate: ZonesRegistryDocument | null = null;
      if (this.cloudProvider.readZonesRegistry && this.cloudProvider.writeZonesRegistry) {
        const reg = await this.cloudProvider.readZonesRegistry();
        const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
        if (rIdx >= 0) {
          const nextMembers = (reg.zones[rIdx].memberDevices ?? []).filter(
            (d) => d !== cfg.deviceName,
          );
          const nextVotes = (reg.zones[rIdx].deleteVotes ?? []).filter(
            (d) => d !== cfg.deviceName,
          );
          reg.zones[rIdx].memberDevices = nextMembers;
          reg.zones[rIdx].deleteVotes = nextVotes;
          reg.updatedAt = new Date().toISOString();

          const quorum = computeZoneDeleteQuorum(nextMembers, nextVotes);
          if (zoneId !== DEFAULT_ZONE_ID && nextVotes.length > 0 && quorum.reached) {
            await this.executeZoneDeletion(zoneId, reg);
            zoneDeletedByQuorum = true;
          } else {
            await this.cloudProvider.writeZonesRegistry(reg);
            regAfterUpdate = reg;
          }
        }
      }

      if (!zoneDeletedByQuorum) {
        const remoteDoc = await this.cloudProvider.readRemoteListFile(zoneId);
        if (remoteDoc) {
          const nextKnown = (remoteDoc.knownDevices ?? []).filter((d) => d !== cfg.deviceName);
          const filteredEntries = remoteDoc.entries.map((e) => ({
            ...e,
            syncedDevices: (e.syncedDevices ?? []).filter((d) => d !== cfg.deviceName),
          }));
          const purged = await this.purgeReadyEntriesOnCloud({
            ...remoteDoc,
            knownDevices: nextKnown,
            entries: filteredEntries,
          });
          await this.cloudProvider.writeRemoteListFile(purged.doc, zoneId);
        }
      } else {
        void regAfterUpdate;
      }
    }

    if (zoneDeletedByQuorum) {
      const latestAfterDel = await this.configService.loadConfig();
      return latestAfterDel.zones ?? [];
    }

    const anotherJoined = zones.find((z) => z.joined && z.localFolderPath);
    const nextActiveId =
      cfg.activeZoneId === zoneId ? (anotherJoined?.zoneId ?? DEFAULT_ZONE_ID) : cfg.activeZoneId;
    const nextFolderPath =
      cfg.activeZoneId === zoneId ? (anotherJoined?.localFolderPath ?? null) : cfg.syncFolderPath;

    await this.configService.saveConfig({
      activeZoneId: nextActiveId,
      syncFolderPath: nextFolderPath,
      zones,
    });
    this.clearSafetyAlert(zoneId);
    await this.folderWatcher.syncWatchedZones();

    this.appendLog('INFO', 'ZONE_LEFT', `👋 Đã rời khỏi vùng đồng bộ "${zoneId}".`);
    return zones;
  }

  /**
   * Gỡ danh sách thiết bị khỏi vùng (ví dụ thiết bị cũ không còn dùng), đồng thời đánh giá lại quorum xóa vùng
   * và dọn ngay các file tạm/tombstone đang bị kẹt chờ các thiết bị đó.
   */
  public async removeZoneDevices(
    zoneId: string,
    deviceNames: string[],
  ): Promise<{
    zones: LocalZoneBinding[];
    removedDevices: string[];
    purgedRelayCount: number;
    purgedTombstoneCount: number;
    zoneDeleted?: boolean;
  }> {
    const cfg = await this.configService.loadConfig();
    const removedDevices = Array.from(
      new Set(
        (deviceNames ?? [])
          .map((d) => d.trim())
          .filter((d) => Boolean(d) && d !== cfg.deviceName),
      ),
    );

    if (removedDevices.length === 0) {
      return {
        zones: cfg.zones ?? [],
        removedDevices: [],
        purgedRelayCount: 0,
        purgedTombstoneCount: 0,
      };
    }

    const removedSet = new Set(removedDevices);
    let purgedRelayCount = 0;
    let purgedTombstoneCount = 0;
    let zoneDeleted = false;

    const zones = (cfg.zones ?? []).map((z) =>
      z.zoneId === zoneId
        ? {
            ...z,
            memberDevices: (z.memberDevices ?? []).filter((d) => !removedSet.has(d)),
            deleteVotes: (z.deleteVotes ?? []).filter((d) => !removedSet.has(d)),
          }
        : z,
    );

    const cloudReady = await this.cloudProvider.isReady();
    if (cloudReady) {
      if (this.cloudProvider.readZonesRegistry && this.cloudProvider.writeZonesRegistry) {
        const reg = await this.cloudProvider.readZonesRegistry();
        const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
        if (rIdx >= 0) {
          const nextMembers = (reg.zones[rIdx].memberDevices ?? []).filter(
            (d) => !removedSet.has(d),
          );
          const nextVotes = (reg.zones[rIdx].deleteVotes ?? []).filter(
            (d) => !removedSet.has(d),
          );
          reg.zones[rIdx].memberDevices = nextMembers;
          reg.zones[rIdx].deleteVotes = nextVotes;
          reg.updatedAt = new Date().toISOString();

          const quorum = computeZoneDeleteQuorum(nextMembers, nextVotes);
          if (zoneId !== DEFAULT_ZONE_ID && nextVotes.length > 0 && quorum.reached) {
            await this.executeZoneDeletion(zoneId, reg);
            zoneDeleted = true;
          } else {
            await this.cloudProvider.writeZonesRegistry(reg);
          }
        }
      }

      if (!zoneDeleted) {
        const remoteDoc = await this.cloudProvider.readRemoteListFile(zoneId);
        if (remoteDoc) {
          const nextKnown = (remoteDoc.knownDevices ?? []).filter((d) => !removedSet.has(d));
          const filteredEntries = remoteDoc.entries.map((e) => ({
            ...e,
            syncedDevices: (e.syncedDevices ?? [e.updatedBy]).filter((d) => !removedSet.has(d)),
          }));
          const purged = await this.purgeReadyEntriesOnCloud({
            ...remoteDoc,
            knownDevices: nextKnown,
            entries: filteredEntries,
          });
          purgedRelayCount = purged.purgedRelayCount;
          purgedTombstoneCount = purged.purgedTombstoneCount;
          await this.cloudProvider.writeRemoteListFile(purged.doc, zoneId);

          const localZone = zones.find((z) => z.zoneId === zoneId);
          if (localZone?.joined && localZone.localFolderPath) {
            await this.fileIndexer
              .writeLocalListFile(localZone.localFolderPath, purged.doc)
              .catch(() => undefined);
          }
        }
      }
    }

    if (zoneDeleted) {
      const latestAfterDel = await this.configService.loadConfig();
      return {
        zones: latestAfterDel.zones ?? [],
        removedDevices,
        purgedRelayCount,
        purgedTombstoneCount,
        zoneDeleted: true,
      };
    }

    await this.configService.saveConfig({ zones });
    this.appendLog(
      'INFO',
      'ZONE_DEVICES_REMOVED',
      `🧹 Đã gỡ ${removedDevices.length} thiết bị khỏi vùng "${zoneId}" (${removedDevices.join(', ')}) — Tự hủy ${purgedRelayCount} file tạm & dọn ${purgedTombstoneCount} dòng DELETED.`,
    );

    return {
      zones,
      removedDevices,
      purgedRelayCount,
      purgedTombstoneCount,
      zoneDeleted: false,
    };
  }

  /**
   * Thực thi xóa vùng khi đạt đủ đồng thuận >= 2/3: xóa thư mục vùng trên Drive và gỡ khỏi `zones-registry.json`,
   * nhưng luôn giữ nguyên toàn bộ dữ liệu trên ổ cứng máy người dùng.
   */
  private async executeZoneDeletion(
    zoneId: string,
    existingReg: ZonesRegistryDocument | null,
  ): Promise<LocalZoneBinding[]> {
    if (!zoneId || zoneId === DEFAULT_ZONE_ID) {
      throw new Error('Không thể xóa Vùng Mặc Định (Default).');
    }

    const cfg = await this.configService.loadConfig();
    const localTarget = (cfg.zones ?? []).find((z) => z.zoneId === zoneId);
    const regTarget = existingReg?.zones.find((z) => z.zoneId === zoneId);
    const driveFolderId = regTarget?.driveFolderId || localTarget?.driveFolderId || null;

    if (await this.cloudProvider.isReady()) {
      if (this.cloudProvider.deleteZoneData) {
        await this.cloudProvider.deleteZoneData(zoneId, driveFolderId).catch(() => undefined);
      } else if (driveFolderId) {
        await this.cloudProvider.deleteRemoteFile(driveFolderId).catch(() => undefined);
      }

      if (this.cloudProvider.writeZonesRegistry) {
        const regToUpdate =
          existingReg ??
          (this.cloudProvider.readZonesRegistry
            ? await this.cloudProvider.readZonesRegistry()
            : { updatedAt: new Date().toISOString(), zones: [] });
        regToUpdate.zones = regToUpdate.zones.filter((z) => z.zoneId !== zoneId);
        regToUpdate.updatedAt = new Date().toISOString();
        await this.cloudProvider.writeZonesRegistry(regToUpdate);
      }
    }

    // Chỉ gỡ liên kết vùng và ngừng theo dõi; giữ nguyên toàn bộ dữ liệu trên ổ cứng máy
    const remainingZones = (cfg.zones ?? []).filter((z) => z.zoneId !== zoneId);
    const anotherJoined = remainingZones.find((z) => z.joined && z.localFolderPath);
    const nextActiveId =
      cfg.activeZoneId === zoneId ? (anotherJoined?.zoneId ?? DEFAULT_ZONE_ID) : cfg.activeZoneId;
    const nextFolderPath =
      cfg.activeZoneId === zoneId ? (anotherJoined?.localFolderPath ?? null) : cfg.syncFolderPath;

    await this.configService.saveConfig({
      activeZoneId: nextActiveId,
      syncFolderPath: nextFolderPath,
      zones: remainingZones,
    });
    this.clearSafetyAlert(zoneId);
    await this.folderWatcher.syncWatchedZones();

    this.appendLog(
      'WARN',
      'ZONE_DELETED',
      `🗑️ Vùng "${localTarget?.zoneName || regTarget?.zoneName || zoneId}" (${zoneId}) đã đạt đủ đồng thuận >= 2/3 và được xóa khỏi Cloud (dữ liệu trên máy vẫn được giữ nguyên).`,
    );

    return remainingZones;
  }

  /** Đổi tên hiển thị của vùng đồng bộ trên cả `zones-registry.json` (Cloud) và config cục bộ. */
  public async renameZone(zoneId: string, newZoneName: string): Promise<LocalZoneBinding> {
    const trimmed = newZoneName.trim();
    if (!trimmed) {
      throw new Error('Tên vùng mới không được để trống.');
    }

    const cfg = await this.configService.loadConfig();
    const existsLocal = (cfg.zones ?? []).some((z) => z.zoneId === zoneId);
    if (!existsLocal) {
      throw new Error(`Không tìm thấy vùng "${zoneId}".`);
    }

    if ((await this.cloudProvider.isReady()) && this.cloudProvider.readZonesRegistry && this.cloudProvider.writeZonesRegistry) {
      const reg = await this.cloudProvider.readZonesRegistry();
      const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
      if (rIdx >= 0) {
        reg.zones[rIdx].zoneName = trimmed;
        reg.updatedAt = new Date().toISOString();
        await this.cloudProvider.writeZonesRegistry(reg);
      }
    }

    const updatedZones = (cfg.zones ?? []).map((z) =>
      z.zoneId === zoneId ? { ...z, zoneName: trimmed } : z,
    );
    await this.configService.saveConfig({ zones: updatedZones });
    const updatedZone = updatedZones.find((z) => z.zoneId === zoneId)!;

    this.appendLog('INFO', 'ZONE_RENAMED', `✏️ Đã đổi tên vùng "${zoneId}" thành "${trimmed}".`);
    return updatedZone;
  }

  /**
   * Bỏ phiếu (hoặc rút phiếu) xóa một vùng non-default theo cơ chế đồng thuận >= 2/3 thành viên.
   * Khi `quorum.reached === true`, lập tức gọi `executeZoneDeletion` để xóa vùng trên Cloud.
   */
  public async voteDeleteZone(
    zoneId: string,
    approve = true,
  ): Promise<{
    deleted: boolean;
    zone: LocalZoneBinding | null;
    zones: LocalZoneBinding[];
    quorum: ZoneDeleteQuorumInfo;
  }> {
    if (!zoneId || zoneId === DEFAULT_ZONE_ID) {
      throw new Error('Không thể xóa Vùng Mặc Định (Default) vì đang chứa cấu hình gốc.');
    }

    const cfg = await this.configService.loadConfig();
    const localZone = (cfg.zones ?? []).find((z) => z.zoneId === zoneId);
    if (!localZone) {
      throw new Error(`Không tìm thấy vùng "${zoneId}".`);
    }

    let reg: ZonesRegistryDocument | null = null;
    let memberDevices = [...(localZone.memberDevices ?? [])];
    let currentVotes = [...(localZone.deleteVotes ?? [])];

    const cloudReady = await this.cloudProvider.isReady();
    if (cloudReady && this.cloudProvider.readZonesRegistry) {
      reg = await this.cloudProvider.readZonesRegistry();
      const regZone = reg.zones.find((z) => z.zoneId === zoneId);
      if (regZone) {
        memberDevices = [...(regZone.memberDevices ?? memberDevices)];
        currentVotes = [...(regZone.deleteVotes ?? currentVotes)];
      }
    }

    const voteSet = new Set(currentVotes.map((v) => v.trim()).filter(Boolean));
    if (approve) {
      voteSet.add(cfg.deviceName);
    } else {
      voteSet.delete(cfg.deviceName);
    }
    const nextVotes = [...voteSet];

    const quorum = computeZoneDeleteQuorum(memberDevices, nextVotes);
    if (quorum.reached) {
      if (reg) {
        const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
        if (rIdx >= 0) {
          reg.zones[rIdx].deleteVotes = quorum.validVotes;
        }
      }
      const remainingZones = await this.executeZoneDeletion(zoneId, reg);
      return {
        deleted: true,
        zone: null,
        zones: remainingZones,
        quorum,
      };
    }

    if (cloudReady && reg && this.cloudProvider.writeZonesRegistry) {
      const rIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
      if (rIdx >= 0) {
        reg.zones[rIdx].deleteVotes = quorum.validVotes;
        reg.updatedAt = new Date().toISOString();
        await this.cloudProvider.writeZonesRegistry(reg);
      }
    }

    const nextZones = (cfg.zones ?? []).map((z) =>
      z.zoneId === zoneId
        ? {
            ...z,
            memberDevices,
            deleteVotes: quorum.validVotes,
          }
        : z,
    );
    await this.configService.saveConfig({ zones: nextZones });
    const updatedZone = nextZones.find((z) => z.zoneId === zoneId) ?? null;

    this.appendLog(
      'INFO',
      'ZONE_DELETE_VOTE',
      approve
        ? `🗳️ ${cfg.deviceName} đã bỏ phiếu xóa vùng "${localZone.zoneName}" (${quorum.voteCount}/${quorum.requiredVotes} phiếu đồng thuận cần thiết).`
        : `↩️ ${cfg.deviceName} đã rút phiếu xóa vùng "${localZone.zoneName}" (${quorum.voteCount}/${quorum.requiredVotes}).`,
    );

    return {
      deleted: false,
      zone: updatedZone,
      zones: nextZones,
      quorum,
    };
  }

  /** Chuyển vùng đang hoạt động (active zone) sang `zoneId` và cập nhật lại thư mục theo dõi của watcher. */
  public async activateZone(zoneId: string): Promise<LocalZoneBinding> {
    const cfg = await this.configService.loadConfig();
    const target = (cfg.zones ?? []).find((z) => z.zoneId === zoneId);
    if (!target || !target.joined || !target.localFolderPath) {
      throw new Error(`Chưa tham gia hoặc chưa chọn thư mục cho vùng "${zoneId}".`);
    }

    await this.configService.saveConfig({
      activeZoneId: zoneId,
      syncFolderPath: target.localFolderPath,
      lastSyncedRevision: target.lastSyncedRevision,
    });
    await this.folderWatcher.switchWatchedFolder(target.localFolderPath);
    await this.folderWatcher.syncWatchedZones();

    return target;
  }

  /**
   * Xử lý cảnh báo an toàn (Safety Alert) của một vùng theo 5 hành động người dùng chọn:
   * 1. `LEAVE_ZONE`: rời vùng và gỡ cảnh báo.
   * 2. `RECREATE_AND_RESTORE`: tạo lại thư mục bị mất, xóa baseline để tải lại toàn bộ từ Cloud.
   * 3. `REBIND_FOLDER`: gắn vùng sang thư mục mới, reset baseline & revision về 0.
   * 4. `CONFIRM_REPLACE_DELETE`: xác nhận cố ý xóa hàng loạt, cho phép sync vượt qua Mass Delete Guard.
   * 5. `RESTORE_MISSING_KEEP_NEW`: giữ file mới trên đĩa, xóa key bị thiếu khỏi baseline & tombstone cục bộ để khôi phục phần bị mất từ Cloud.
   */
  public async resolveSafetyAlert(
    zoneId: string,
    action: ZoneSafetyResolutionAction,
    options?: {
      newFolderPath?: string;
      existingDataStrategy?: ExistingDataStrategy;
    },
  ): Promise<{
    alertCleared: boolean;
    zones: LocalZoneBinding[];
    summary: SyncRunSummary | null;
    safetyAlerts: ZoneSafetyAlert[];
  }> {
    const cfg = await this.configService.loadConfig();
    const zone = (cfg.zones ?? []).find((z) => z.zoneId === zoneId);
    const activeZoneId = cfg.activeZoneId || DEFAULT_ZONE_ID;
    const localFolderPath =
      zone?.localFolderPath ?? (zoneId === activeZoneId ? cfg.syncFolderPath : null);

    if (action === 'LEAVE_ZONE') {
      this.clearSafetyAlert(zoneId);
      const zones = await this.leaveZone(zoneId);
      return {
        alertCleared: true,
        zones,
        summary: null,
        safetyAlerts: this.getSafetyAlerts(),
      };
    }

    if (action === 'RECREATE_AND_RESTORE') {
      if (!localFolderPath) {
        throw new Error(`Vùng "${zoneId}" chưa có đường dẫn thư mục để khôi phục.`);
      }
      await fs.mkdir(localFolderPath, { recursive: true });
      const persisted = await this.loadSyncState();
      const nextZoneBaselines = {
        ...(persisted.zoneBaselines ?? {}),
        [zoneId]: {
          folderPath: localFolderPath,
          baselineHashes: {},
          lastSyncedAt: persisted.zoneBaselines?.[zoneId]?.lastSyncedAt ?? null,
        },
      };
      const matchesTopLevel =
        persisted.folderPath && path.resolve(persisted.folderPath) === path.resolve(localFolderPath);
      await this.saveSyncState({
        folderPath: persisted.folderPath,
        baselineHashes: matchesTopLevel ? {} : persisted.baselineHashes,
        lastSyncedAt: persisted.lastSyncedAt,
        zoneBaselines: nextZoneBaselines,
      });
      this.clearSafetyAlert(zoneId);
      await this.folderWatcher.reattachZoneWatcher(zoneId, localFolderPath);
      const summary = await this.syncZone(zoneId, 'SAFETY_RESTORE_FOLDER');
      const latestCfg = await this.configService.loadConfig();
      return {
        alertCleared: true,
        zones: latestCfg.zones ?? [],
        summary,
        safetyAlerts: this.getSafetyAlerts(),
      };
    }

    if (action === 'REBIND_FOLDER') {
      const rawNewPath = options?.newFolderPath?.trim();
      if (!rawNewPath) {
        throw new Error('Vui lòng chọn đường dẫn thư mục mới.');
      }
      const strategy = options?.existingDataStrategy ?? 'MERGE_ALL';
      this.assertFolderNotBoundToOtherZone(rawNewPath, strategy, zoneId, cfg.zones ?? []);

      this.suppressFolderSwitchEvent = true;
      let resolvedNewPath: string;
      try {
        const switchRes = await this.folderService.switchSyncFolder(
          rawNewPath,
          'POINT_ONLY',
          strategy,
          { skipConfigSave: true },
        );
        resolvedNewPath = switchRes.newPath;

        const latestCfg = await this.configService.loadConfig();
        const updatedZones = (latestCfg.zones ?? []).map((z) =>
          z.zoneId === zoneId
            ? {
                ...z,
                joined: true,
                localFolderPath: resolvedNewPath,
                lastSyncedRevision: 0,
              }
            : z,
        );
        await this.configService.saveConfig({
          syncFolderPath: activeZoneId === zoneId ? resolvedNewPath : latestCfg.syncFolderPath,
          lastSyncedRevision: activeZoneId === zoneId ? 0 : latestCfg.lastSyncedRevision,
          zones: updatedZones,
        });
      } finally {
        this.suppressFolderSwitchEvent = false;
      }

      const persisted = await this.loadSyncState();
      const nextZoneBaselines = {
        ...(persisted.zoneBaselines ?? {}),
        [zoneId]: {
          folderPath: resolvedNewPath,
          baselineHashes: {},
          lastSyncedAt: null,
        },
      };
      await this.saveSyncState({
        folderPath: activeZoneId === zoneId ? resolvedNewPath : persisted.folderPath,
        baselineHashes: activeZoneId === zoneId ? {} : persisted.baselineHashes,
        lastSyncedAt: persisted.lastSyncedAt,
        zoneBaselines: nextZoneBaselines,
      });

      this.clearSafetyAlert(zoneId);
      await this.folderWatcher.reattachZoneWatcher(zoneId, resolvedNewPath);
      const summary = await this.syncZone(zoneId, 'SAFETY_REBIND_FOLDER');
      const finalCfg = await this.configService.loadConfig();
      return {
        alertCleared: true,
        zones: finalCfg.zones ?? [],
        summary,
        safetyAlerts: this.getSafetyAlerts(),
      };
    }

    if (action === 'CONFIRM_REPLACE_DELETE') {
      this.clearSafetyAlert(zoneId);
      const summary = await this.syncZone(zoneId, 'SAFETY_CONFIRM_REPLACE', {
        bypassMassDeleteGuard: true,
      });
      const finalCfg = await this.configService.loadConfig();
      return {
        alertCleared: true,
        zones: finalCfg.zones ?? [],
        summary,
        safetyAlerts: this.getSafetyAlerts(),
      };
    }

    if (action === 'RETRY_AFTER_FREE_SPACE') {
      const prevAlert = this.safetyAlerts.get(zoneId);
      if (localFolderPath) {
        const freeBytes = await this.getFreeDiskBytes(localFolderPath);
        const neededBytes = prevAlert?.requiredBytes ?? this.diskSafetyMarginBytes;
        if (freeBytes !== null && freeBytes < neededBytes) {
          await this.reportLowDiskSpace({
            zoneId,
            zoneName: zone?.zoneName || prevAlert?.zoneName || zoneId,
            localFolderPath,
            availableBytes: freeBytes,
            requiredBytes: neededBytes,
            blockedPaths: prevAlert?.blockedPaths ?? [],
            baselineCount: prevAlert?.baselineCount,
          });
          return {
            alertCleared: false,
            zones: cfg.zones ?? [],
            summary: null,
            safetyAlerts: this.getSafetyAlerts(),
          };
        }
      }
      this.clearSafetyAlert(zoneId);
      const summary = await this.syncZone(zoneId, 'SAFETY_RETRY_DISK_SPACE');
      const finalCfg = await this.configService.loadConfig();
      return {
        alertCleared: !this.hasSafetyAlert(zoneId),
        zones: finalCfg.zones ?? [],
        summary,
        safetyAlerts: this.getSafetyAlerts(),
      };
    }

    if (action === 'RESTORE_MISSING_KEEP_NEW') {
      if (!localFolderPath) {
        throw new Error(`Vùng "${zoneId}" chưa có đường dẫn thư mục để khôi phục.`);
      }
      await fs.mkdir(localFolderPath, { recursive: true });
      const { doc: currentDiskDoc } = await this.fileIndexer.scanAndSyncLocalListFile(
        localFolderPath,
        cfg.deviceName,
        { createIfMissing: false, writeLocalList: false },
      );
      const activeSet = new Set(
        currentDiskDoc.entries.filter((e) => e.status === 'ACTIVE').map((e) => e.relativePath),
      );

      const persisted = await this.loadSyncState();
      const prevBaseline = this.getZoneBaselineHashes(persisted, zoneId, localFolderPath);
      const missingKeys = Object.keys(prevBaseline).filter((k) => !activeSet.has(k));
      const nextZoneBaseline: Record<string, string> = {};
      for (const [k, v] of Object.entries(prevBaseline)) {
        if (activeSet.has(k)) {
          nextZoneBaseline[k] = v;
        }
      }

      const missingSet = new Set(missingKeys);
      const nextTopBaseline: Record<string, string> = {};
      const matchesTopLevel =
        persisted.folderPath && path.resolve(persisted.folderPath) === path.resolve(localFolderPath);
      for (const [k, v] of Object.entries(persisted.baselineHashes ?? {})) {
        if (!matchesTopLevel || !missingSet.has(k)) {
          nextTopBaseline[k] = v;
        }
      }

      await this.saveSyncState({
        folderPath: persisted.folderPath,
        baselineHashes: nextTopBaseline,
        lastSyncedAt: persisted.lastSyncedAt,
        zoneBaselines: {
          ...(persisted.zoneBaselines ?? {}),
          [zoneId]: {
            folderPath: localFolderPath,
            baselineHashes: nextZoneBaseline,
            lastSyncedAt: persisted.zoneBaselines?.[zoneId]?.lastSyncedAt ?? persisted.lastSyncedAt,
          },
        },
      });

      const localList = await this.fileIndexer.readLocalListFile(localFolderPath);
      if (localList.entries.length > 0) {
        const cleanedEntries = localList.entries.filter(
          (e) => !(e.status === 'DELETED' && missingSet.has(e.relativePath)),
        );
        if (cleanedEntries.length !== localList.entries.length) {
          await this.fileIndexer.writeLocalListFile(localFolderPath, {
            ...localList,
            entries: cleanedEntries,
          });
        }
      }

      this.clearSafetyAlert(zoneId);
      const summary = await this.syncZone(zoneId, 'SAFETY_RESTORE_KEEP_NEW');
      const finalCfg = await this.configService.loadConfig();
      return {
        alertCleared: true,
        zones: finalCfg.zones ?? [],
        summary,
        safetyAlerts: this.getSafetyAlerts(),
      };
    }

    throw new Error(`Hành động xử lý an toàn không hợp lệ: ${String(action)}`);
  }

  /** Thực thi một chu kỳ đồng bộ đầy đủ cho riêng `zoneId` (có khóa `isSyncing` chống chạy song song). */
  public async syncZone(
    zoneId: string,
    reason = 'MANUAL_ZONE',
    options?: { bypassMassDeleteGuard?: boolean },
  ): Promise<SyncRunSummary | null> {
    if (this.isSyncing) {
      this.pendingSyncReason = `${reason}_${zoneId}`;
      return this.lastSummary;
    }

    const cfg = await this.configService.loadConfig();
    const zone = (cfg.zones ?? []).find((z) => z.zoneId === zoneId);
    if (!zone || !zone.joined || !zone.localFolderPath) {
      return null;
    }

    const cloudReady = await this.cloudProvider.isReady();
    if (!cloudReady) {
      return null;
    }

    this.isSyncing = true;
    this.lastError = null;
    this.setProgress('PREPARING', 0, 0, null, `Chuẩn bị đồng bộ vùng ${zone.zoneName || zoneId}...`);
    this.emit('syncStarted', { reason });
    try {
      const summary = await this.performSyncCycle(
        zone.localFolderPath,
        cfg.deviceName,
        reason,
        zoneId,
        options,
      );
      this.lastSummary = summary;
      this.lastSyncedAt = summary.completedAt;
      this.emit('syncCompleted', summary);
      return summary;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.appendLog('ERROR', 'SYNC_FAILED', `Lỗi đồng bộ vùng "${zoneId}" (${reason}): ${msg}`);
      this.emit('syncError', { reason, error: msg });
      throw err;
    } finally {
      this.isSyncing = false;
      this.clearProgress();
      if (this.pendingSyncReason) {
        const nextReason = this.pendingSyncReason;
        this.pendingSyncReason = null;
        void this.syncNow(nextReason).catch(() => undefined);
      }
    }
  }

  /**
   * Chu kỳ đồng bộ 2 chiều cốt lõi gồm 5 pha cho một vùng:
   * - Kiểm tra trước (Pre-check): phát hiện thư mục cục bộ bị mất nếu vùng đã có lịch sử sync (`MISSING_LOCAL_FOLDER`).
   * - Pha 1: Quét thư mục cục bộ (chỉ đọc, chưa ghi `list-file.md` ra đĩa trước khi qua guard).
   * - Pha 2: Đọc `list-file.md` trên Cloud và hợp nhất danh sách `knownDevices`.
   * - Pha 3: Tính 3-way diff theo `baselineHashes`, chạy Mass Delete Guard và ghi nhận ACK `syncedDevices`.
   * - Pha 4 (4A..4G): Xử lý xung đột, tải về, xóa cục bộ, đẩy lên, đẩy lại theo yêu cầu relay, đánh dấu xóa lên Cloud,
   *   và Ephemeral Relay Auto-Purge / Tombstone GC.
   * - Pha 5: Chốt `list-file.md` (Cloud & local), cập nhật `baselineHashes`, gửi thông báo Telegram và lưu config.
   */
  private async performSyncCycle(
    syncFolderPath: string,
    deviceName: string,
    reason: string,
    zoneId = DEFAULT_ZONE_ID,
    options?: { bypassMassDeleteGuard?: boolean },
  ): Promise<SyncRunSummary> {
    const persistedState = await this.loadSyncState();
    const baselineHashes = this.getZoneBaselineHashes(persistedState, zoneId, syncFolderPath);
    const cfgForGuard = await this.configService.loadConfig();
    const zoneForGuard = (cfgForGuard.zones ?? []).find((z) => z.zoneId === zoneId);
    const zoneNameForGuard = zoneForGuard?.zoneName || zoneId;
    const baselineCount = Object.keys(baselineHashes).length;
    const hasSyncedHistory =
      baselineCount > 0 || (zoneForGuard?.lastSyncedRevision ?? cfgForGuard.lastSyncedRevision ?? 0) > 0;

    // Kiểm tra trước khi quét: nếu thư mục gốc biến mất nhưng máy đã từng sync trước đó,
    // phải dừng ngay và bật cảnh báo `MISSING_LOCAL_FOLDER` thay vì tạo thư mục rỗng rồi xóa nhầm toàn bộ Cloud.
    const dirExists = await this.fileIndexer.directoryExists(syncFolderPath);
    if (!dirExists && hasSyncedHistory) {
      this.setSafetyAlert({
        zoneId,
        zoneName: zoneNameForGuard,
        localFolderPath: syncFolderPath,
        kind: 'MISSING_LOCAL_FOLDER',
        detectedAt: new Date().toISOString(),
        message: buildZoneSafetyAlertMessage(
          'MISSING_LOCAL_FOLDER',
          zoneNameForGuard,
          baselineCount,
          baselineCount,
          0,
        ),
        baselineCount,
        missingCount: baselineCount,
        addedCount: 0,
        sampleMissingPaths: Object.keys(baselineHashes).slice(0, 10),
        sampleAddedPaths: [],
      });
      return {
        reason: `${reason}_PAUSED_MISSING_FOLDER`,
        uploadedCount: 0,
        downloadedCount: 0,
        deletedLocallyCount: 0,
        markedDeletedRemotelyCount: 0,
        conflictsCount: 0,
        revision: zoneForGuard?.lastSyncedRevision ?? cfgForGuard.lastSyncedRevision ?? 0,
        completedAt: new Date().toISOString(),
      };
    }

    this.setProgress('SCANNING', 0, 0, syncFolderPath, 'Đang quét thư mục cục bộ...');
    // 1. Scan local folder without prematurely recreating a deleted folder or mutating disk list-file before guard checks
    const { doc: localDoc } = await this.fileIndexer.scanAndSyncLocalListFile(
      syncFolderPath,
      deviceName,
      { createIfMissing: !hasSyncedHistory, writeLocalList: false },
    );

    this.setProgress('PREPARING', 0, 0, null, 'Đang đọc chỉ mục từ Google Drive...');
    // 2. Read remote list-file.md from Google Drive / Cloud for this zone
    const remoteExisting = await this.cloudProvider.readRemoteListFile(zoneId);
    const remoteDoc: ListFileDocument = remoteExisting ?? {
      lastUpdatedAt: new Date(0).toISOString(),
      updatedByDevice: 'None',
      revision: 0,
      knownDevices: [],
      entries: [],
    };

    const knownDevicesSet = new Set<string>(remoteDoc.knownDevices ?? []);
    if (
      remoteDoc.updatedByDevice &&
      remoteDoc.updatedByDevice !== 'None' &&
      remoteDoc.updatedByDevice !== 'Unknown'
    ) {
      knownDevicesSet.add(remoteDoc.updatedByDevice);
    }
    const newDeviceJoined = !knownDevicesSet.has(deviceName);
    knownDevicesSet.add(deviceName);
    const knownDevices = [...knownDevicesSet].sort((a, b) => a.localeCompare(b));

    const localActiveMap = new Map<string, FileIndexEntry>();
    for (const entry of localDoc.entries) {
      if (entry.status === 'ACTIVE') {
        localActiveMap.set(entry.relativePath, entry);
      }
    }

    // 3. Diff local entries vs remote list-file.md using 3-way baselineHashes
    const diff = diffListFiles(localDoc.entries, remoteDoc, baselineHashes);
    // Chặn xóa nhầm hàng loạt khi phần lớn file trong baseline đột ngột biến mất (ví dụ đổi nhầm ổ đĩa/thư mục).
    if (!options?.bypassMassDeleteGuard) {
      const guard = evaluateMassDeleteGuard({ baselineHashes, diff });
      if (guard.triggered) {
        this.setSafetyAlert({
          zoneId,
          zoneName: zoneNameForGuard,
          localFolderPath: syncFolderPath,
          kind: 'MASS_DELETE_GUARD',
          detectedAt: new Date().toISOString(),
          message: buildZoneSafetyAlertMessage(
            'MASS_DELETE_GUARD',
            zoneNameForGuard,
            guard.baselineCount,
            guard.missingCount,
            guard.addedCount,
          ),
          baselineCount: guard.baselineCount,
          missingCount: guard.missingCount,
          addedCount: guard.addedCount,
          sampleMissingPaths: guard.missingPaths.slice(0, 10),
          sampleAddedPaths: guard.addedPaths.slice(0, 10),
        });
        return {
          reason: `${reason}_PAUSED_MASS_DELETE`,
          uploadedCount: 0,
          downloadedCount: 0,
          deletedLocallyCount: 0,
          markedDeletedRemotelyCount: 0,
          conflictsCount: 0,
          revision: zoneForGuard?.lastSyncedRevision ?? remoteDoc.revision ?? 0,
          completedAt: new Date().toISOString(),
        };
      }
    }
    const prevZoneAlert = this.safetyAlerts.get(zoneId);
    if (prevZoneAlert && prevZoneAlert.kind !== 'LOW_DISK_SPACE') {
      this.clearSafetyAlert(zoneId);
    }

    this.setProgress('PREPARING', 0, 0, null, 'Đang tính toán thay đổi cần đồng bộ...');

    // Ghi nhận ACK (`syncedDevices`) cho các entry đã khớp hash cục bộ hoặc đã xóa xong trên máy này,
    // làm cơ sở cho bước 4G (Ephemeral Relay Auto-Purge & Tombstone GC) biết khi nào mọi thiết bị đã nhận đủ.
    let syncedDevicesAckChanged = false;
    const finalEntriesMap = new Map<string, FileIndexEntry>();
    for (const entry of remoteDoc.entries) {
      const localMatch = localActiveMap.get(entry.relativePath);
      if (entry.status === 'ACTIVE' && localMatch && localMatch.sha256 === entry.sha256) {
        const prevSynced = entry.syncedDevices ?? [entry.updatedBy];
        const mergedSynced = Array.from(new Set([...prevSynced, deviceName]));
        if (!entry.syncedDevices || mergedSynced.length !== prevSynced.length) {
          syncedDevicesAckChanged = true;
        }
        finalEntriesMap.set(entry.relativePath, {
          ...entry,
          syncedDevices: mergedSynced,
        });
      } else if (entry.status === 'DELETED' && !localMatch) {
        const prevDelSynced = entry.syncedDevices ?? [entry.updatedBy];
        const mergedDelSynced = Array.from(new Set([...prevDelSynced, deviceName]));
        if (!entry.syncedDevices || mergedDelSynced.length !== prevDelSynced.length) {
          syncedDevicesAckChanged = true;
        }
        finalEntriesMap.set(entry.relativePath, {
          ...entry,
          syncedDevices: mergedDelSynced,
        });
      } else {
        finalEntriesMap.set(entry.relativePath, entry);
      }
    }

    const uploadedPaths: string[] = [];
    const downloadedPaths: string[] = [];
    const deletedLocallyPaths: string[] = [];
    const markedDeletedRemotelyPaths: string[] = [];
    const conflictPaths: string[] = [];
    let requestedReuploadCount = 0;
    let relayPurgedCount = 0;
    let lanFilesCount = 0;
    let cloudFilesCount = 0;

    // Dò thiết bị cùng mạng LAN (trừ khi người dùng đặt thủ công CLOUD_ONLY)
    const preferredMode = cfgForGuard.transferMode ?? 'AUTO';
    const lanProbe = await this.syncLanRegistryAndProbe(preferredMode).catch(() => ({
      peers: [] as ReachableLanPeer[],
      lanAuthSecret: cfgForGuard.lanAuthSecret ?? null,
    }));
    const lanAuthSecret = lanProbe.lanAuthSecret;
    const zoneLanPeers = lanProbe.peers.filter((p) => p.zoneIds.includes(zoneId));

    // Tính trước các ứng viên @NEED_UPLOAD sẽ đẩy lại ở bước 4E để thanh Tiến độ Tổng chính xác xuyên suốt cả chu kỳ
    const reuploadCandidates = [...finalEntriesMap.values()].filter((entry) => {
      if (
        entry.status !== 'ACTIVE' ||
        (entry.driveFileId && entry.driveFileId !== '-') ||
        !entry.requestUpload
      ) {
        return false;
      }
      const localMatch = localActiveMap.get(entry.relativePath);
      return Boolean(localMatch && localMatch.sha256 === entry.sha256);
    });

    let overallBytesTotal = 0;
    for (const c of diff.conflicts) {
      overallBytesTotal += (c.remoteEntry.size ?? 0) + (c.localEntry.size ?? 0);
    }
    for (const d of diff.toDownload) {
      if (
        (d.driveFileId && d.driveFileId !== '-') ||
        (preferredMode !== 'CLOUD_ONLY' && zoneLanPeers.length > 0)
      ) {
        overallBytesTotal += d.size ?? 0;
      }
    }
    for (const u of diff.toUpload) {
      overallBytesTotal += u.size ?? 0;
    }
    for (const r of reuploadCandidates) {
      overallBytesTotal += r.size ?? 0;
    }

    const overallTotal =
      diff.conflicts.length +
      diff.toDownload.length +
      diff.toDeleteLocally.length +
      diff.toUpload.length +
      reuploadCandidates.length +
      diff.toMarkDeletedRemotely.length;

    const tracker = new SyncProgressTracker({
      overallTotal,
      overallBytesTotal,
      onEmit: (p) => this.emitProgressSnapshot(p),
    });

    // 4A. Resolve Conflicts safely (.conflict-<deviceName>)
    for (const conflict of diff.conflicts) {
      const { relativePath, localEntry, remoteEntry, winner } = conflict;
      conflictPaths.push(relativePath);
      const conflictKey = `conflict:${relativePath}`;
      const conflictExpectedBytes = (remoteEntry.size ?? 0) + (localEntry.size ?? 0);
      tracker.startTransfer(
        conflictKey,
        'DOWNLOADING',
        relativePath,
        conflictExpectedBytes,
        `Đang xử lý xung đột "${relativePath}"...`,
      );

      if (winner === 'REMOTE') {
        const remoteSize = remoteEntry.size ?? 0;
        // Backup local version -> <name>.conflict-<localDevice>.<ext>
        let conflictRelPath = '';
        await this.folderWatcher.withWriteLock(relativePath, async () => {
          conflictRelPath = await this.fileIndexer.createConflictBackup(
            syncFolderPath,
            relativePath,
            deviceName,
          );
          await this.downloadEntryAtomically(syncFolderPath, remoteEntry, (loaded) =>
            tracker.updateTransfer(
              conflictKey,
              'DOWNLOADING',
              relativePath,
              loaded,
              conflictExpectedBytes,
              `Đang tải bản mới của xung đột "${relativePath}"...`,
            ),
          );
        });

        // Upload the conflict backup file so no device loses it
        const conflictFullPath = path.join(syncFolderPath, ...conflictRelPath.split('/'));
        const conflictStat = await fs.stat(conflictFullPath);
        const conflictHash = await this.fileIndexer.computeFileSha256(conflictFullPath);
        const conflictDriveId = await this.cloudProvider.uploadFile(
          conflictFullPath,
          conflictRelPath,
          undefined,
          zoneId,
          (loaded) =>
            tracker.updateTransfer(
              conflictKey,
              'UPLOADING',
              conflictRelPath,
              remoteSize + loaded,
              remoteSize + conflictStat.size,
              `Đang đẩy bản sao lưu "${conflictRelPath}"...`,
            ),
        );

        finalEntriesMap.set(conflictRelPath, {
          relativePath: conflictRelPath,
          sha256: conflictHash,
          size: conflictStat.size,
          modifiedAt: new Date(Math.floor(conflictStat.mtimeMs)).toISOString(),
          status: 'ACTIVE',
          updatedBy: deviceName,
          driveFileId: conflictDriveId,
          syncedDevices: [deviceName],
          requestUpload: false,
        });
        finalEntriesMap.set(relativePath, {
          ...remoteEntry,
          syncedDevices: Array.from(
            new Set([...(remoteEntry.syncedDevices ?? [remoteEntry.updatedBy]), deviceName]),
          ),
          requestUpload: false,
        });
        downloadedPaths.push(relativePath);
        uploadedPaths.push(conflictRelPath);
        tracker.completeTask(
          conflictKey,
          'UPLOADING',
          relativePath,
          `Đã xử lý xong xung đột "${relativePath}".`,
          remoteSize + conflictStat.size,
        );

        this.appendLog(
          'WARN',
          'CONFLICT_RESOLVED',
          `Xung đột tại "${relativePath}": Giữ bản mới hơn từ ${remoteEntry.updatedBy}, lưu bản máy này thành "${conflictRelPath}".`,
        );
      } else {
        // LOCAL wins! Download remote's version into <name>.conflict-<remoteDevice>.<ext>
        const parsedRel = path.posix.parse(relativePath);
        const safeRemoteDev =
          remoteEntry.updatedBy.replace(/[^a-zA-Z0-9_-]/g, '_') || 'remote';
        const conflictBaseName = `${parsedRel.name}.conflict-${safeRemoteDev}${parsedRel.ext}`;
        const conflictRelPath = parsedRel.dir
          ? `${parsedRel.dir}/${conflictBaseName}`
          : conflictBaseName;

        const remoteConflictEntry: FileIndexEntry = {
          ...remoteEntry,
          relativePath: conflictRelPath,
        };
        const remoteSize = remoteEntry.size ?? 0;
        const localSize = localEntry.size ?? 0;

        await this.folderWatcher.withWriteLock(conflictRelPath, async () => {
          await this.downloadEntryAtomically(syncFolderPath, remoteConflictEntry, (loaded) =>
            tracker.updateTransfer(
              conflictKey,
              'DOWNLOADING',
              conflictRelPath,
              loaded,
              remoteSize + localSize,
              `Đang tải bản sao lưu "${conflictRelPath}"...`,
            ),
          );
        });

        // Upload remote conflict backup under its new conflictRelPath
        const conflictFullPath = path.join(syncFolderPath, ...conflictRelPath.split('/'));
        const conflictDriveId = await this.cloudProvider.uploadFile(
          conflictFullPath,
          conflictRelPath,
          undefined,
          zoneId,
        );
        finalEntriesMap.set(conflictRelPath, {
          ...remoteConflictEntry,
          driveFileId: conflictDriveId,
          syncedDevices: [deviceName],
          requestUpload: false,
        });

        // Upload winning local version as main file
        const localFullPath = path.join(syncFolderPath, ...relativePath.split('/'));
        const mainDriveId = await this.cloudProvider.uploadFile(
          localFullPath,
          relativePath,
          remoteEntry.driveFileId,
          zoneId,
          (loaded) =>
            tracker.updateTransfer(
              conflictKey,
              'UPLOADING',
              relativePath,
              remoteSize + loaded,
              remoteSize + localSize,
              `Đang đẩy bản chính "${relativePath}"...`,
            ),
        );
        finalEntriesMap.set(relativePath, {
          ...localEntry,
          updatedBy: deviceName,
          driveFileId: mainDriveId,
          syncedDevices: [deviceName],
          requestUpload: false,
        });

        uploadedPaths.push(relativePath, conflictRelPath);
        tracker.completeTask(
          conflictKey,
          'UPLOADING',
          relativePath,
          `Đã xử lý xong xung đột "${relativePath}".`,
          remoteSize + localSize,
        );

        this.appendLog(
          'WARN',
          'CONFLICT_RESOLVED',
          `Xung đột tại "${relativePath}": Giữ bản mới hơn của máy này, lưu bản của ${remoteEntry.updatedBy} thành "${conflictRelPath}".`,
        );
      }
    }

    // 4B. Delete local files marked DELETED on remote FIRST to free disk space before downloading new files
    for (const remoteDel of diff.toDeleteLocally) {
      const targetFullPath = path.join(syncFolderPath, ...remoteDel.relativePath.split('/'));
      await this.folderWatcher.withWriteLock(remoteDel.relativePath, async () => {
        await fs.rm(targetFullPath, { force: true });
      });
      const nextDelSynced = Array.from(
        new Set([...(remoteDel.syncedDevices ?? [remoteDel.updatedBy]), deviceName]),
      );
      finalEntriesMap.set(remoteDel.relativePath, {
        ...remoteDel,
        syncedDevices: nextDelSynced,
      });
      deletedLocallyPaths.push(remoteDel.relativePath);
      tracker.completeTask(
        `del-local:${remoteDel.relativePath}`,
        'DELETING',
        remoteDel.relativePath,
        'Đang dọn file đã xóa từ xa...',
        0,
      );
      this.appendLog(
        'INFO',
        'DELETE_LOCAL',
        `Đã xóa file nội bộ "${remoteDel.relativePath}" (theo lệnh xóa từ ${remoteDel.updatedBy}).`,
      );
    }

    // 4C. Download files missing or updated on remote (ưu tiên LAN Direct, fallback Google Drive hoặc @NEED_UPLOAD)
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

    await this.runWithConcurrency(diff.toDownload, this.transferConcurrency, async (remoteEntry) => {
      const dlKey = `dl:${remoteEntry.relativePath}`;
      const expectedBytes = remoteEntry.size ?? 0;

      if (diskFullDetected) {
        diskFullDetected.blockedPaths.push(remoteEntry.relativePath);
        tracker.resetTransfer(dlKey);
        tracker.completeTask(
          dlKey,
          'DOWNLOADING',
          remoteEntry.relativePath,
          'Tạm dừng tải (đầy bộ nhớ)',
          0,
        );
        return;
      }

      const requiredBytes = this.getRequiredDownloadBytes(expectedBytes);
      const freeBytesBefore = await this.getFreeDiskBytes(syncFolderPath);
      if (freeBytesBefore !== null && freeBytesBefore < requiredBytes) {
        recordDiskFull(freeBytesBefore, requiredBytes, remoteEntry.relativePath);
        tracker.resetTransfer(dlKey);
        tracker.completeTask(
          dlKey,
          'DOWNLOADING',
          remoteEntry.relativePath,
          'Tạm dừng tải (đầy bộ nhớ)',
          0,
        );
        return;
      }

      // Thử tải trực tiếp từ máy cùng mạng LAN nếu chế độ không phải CLOUD_ONLY
      if (preferredMode !== 'CLOUD_ONLY' && lanAuthSecret && zoneLanPeers.length > 0) {
        const syncedSet = new Set(remoteEntry.syncedDevices ?? [remoteEntry.updatedBy]);
        const orderedPeers = [...zoneLanPeers].sort((a, b) => {
          const scoreA =
            a.deviceName === remoteEntry.updatedBy ? 2 : syncedSet.has(a.deviceName) ? 1 : 0;
          const scoreB =
            b.deviceName === remoteEntry.updatedBy ? 2 : syncedSet.has(b.deviceName) ? 1 : 0;
          return scoreB - scoreA || a.latencyMs - b.latencyMs;
        });

        for (const peer of orderedPeers) {
          const lanDlMsg = `⚡ Đang tải qua mạng LAN từ ${peer.deviceName}...`;
          tracker.resetTransfer(dlKey);
          tracker.startTransfer(dlKey, 'DOWNLOADING', remoteEntry.relativePath, expectedBytes, lanDlMsg, 'LAN');
          try {
            const normalizedRelPath = remoteEntry.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
            const tmpDir = path.join(syncFolderPath, SYNC_TMP_DIR_NAME);
            await fs.mkdir(tmpDir, { recursive: true });
            const tmpFilePath = path.join(tmpDir, `dl_${crypto.randomUUID()}.tmp`);
            const finalFilePath = path.join(syncFolderPath, ...normalizedRelPath.split('/'));

            try {
              await downloadFileFromLanPeer({
                endpoint: peer.endpoint,
                lanAuthSecret,
                zoneId,
                relativePath: normalizedRelPath,
                destinationPath: tmpFilePath,
                expectedSha256: remoteEntry.sha256,
                idleTimeoutMs: this.lanIdleTimeoutMs,
                onProgress: (loaded, total) => {
                  tracker.updateTransfer(
                    dlKey,
                    'DOWNLOADING',
                    remoteEntry.relativePath,
                    loaded,
                    total > 0 ? total : expectedBytes,
                    lanDlMsg,
                    'LAN',
                  );
                },
              });

              await this.folderWatcher.withWriteLock(remoteEntry.relativePath, async () => {
                await fs.mkdir(path.dirname(finalFilePath), { recursive: true });
                await fs.rename(tmpFilePath, finalFilePath);
                const mtimeDate = new Date(remoteEntry.modifiedAt);
                if (!Number.isNaN(mtimeDate.getTime())) {
                  await fs.utimes(finalFilePath, mtimeDate, mtimeDate);
                }
              });
            } catch (writeErr) {
              await fs.rm(tmpFilePath, { force: true }).catch(() => undefined);
              throw writeErr;
            }

            const nextSynced = Array.from(
              new Set([...(remoteEntry.syncedDevices ?? [remoteEntry.updatedBy]), deviceName]),
            );
            finalEntriesMap.set(remoteEntry.relativePath, {
              ...remoteEntry,
              syncedDevices: nextSynced,
              requestUpload: false,
            });
            downloadedPaths.push(remoteEntry.relativePath);
            lanFilesCount += 1;
            tracker.completeTask(
              dlKey,
              'DOWNLOADING',
              remoteEntry.relativePath,
              lanDlMsg,
              expectedBytes,
              'LAN',
            );
            this.appendLog(
              'SUCCESS',
              'DOWNLOAD_LAN',
              `⚡ Đã tải trực tiếp qua LAN "${remoteEntry.relativePath}" từ ${peer.deviceName}.`,
            );
            return;
          } catch (err) {
            if (isDiskSpaceError(err)) {
              const curFree = (await this.getFreeDiskBytes(syncFolderPath)) ?? 0;
              recordDiskFull(curFree, requiredBytes, remoteEntry.relativePath);
              tracker.resetTransfer(dlKey);
              tracker.completeTask(
                dlKey,
                'DOWNLOADING',
                remoteEntry.relativePath,
                'Tạm dừng tải (đầy bộ nhớ)',
                0,
                'LAN',
              );
              return;
            }
            // Peer lỗi/timeout -> xóa cache probe để lượt sau quét lại, rồi thử peer tiếp hoặc fallback Drive
            this.invalidateLanProbeCache();
          }
        }
      }

      if (preferredMode === 'LAN_ONLY') {
        this.lanOnlyLastSkippedAt.set(zoneId, Date.now());
        tracker.resetTransfer(dlKey);
        tracker.completeTask(
          dlKey,
          'DOWNLOADING',
          remoteEntry.relativePath,
          'Bỏ qua (Chế độ Chỉ mạng LAN)',
          0,
          'LAN',
        );
        this.appendLog(
          'WARN',
          'LAN_ONLY_SKIP',
          `⚠️ Chế độ Chỉ mạng LAN: chưa tải được "${remoteEntry.relativePath}" vì không tìm thấy máy giữ file trong mạng nội bộ.`,
        );
        return;
      }

      if (!remoteEntry.driveFileId || remoteEntry.driveFileId === '-') {
        // File tạm trên trạm trung chuyển đã tự hủy (`driveFileId === '-'`): gắn `requestUpload: true` (@NEED_UPLOAD)
        // và loại máy này khỏi `syncedDevices` để một thiết bị còn giữ bản gốc đẩy lại tạm thời ở pha 4E.
        const filteredSynced = (remoteEntry.syncedDevices ?? [remoteEntry.updatedBy]).filter(
          (d) => d !== deviceName,
        );
        finalEntriesMap.set(remoteEntry.relativePath, {
          ...remoteEntry,
          syncedDevices: filteredSynced,
          requestUpload: true,
        });
        requestedReuploadCount += 1;
        tracker.completeTask(
          dlKey,
          'DOWNLOADING',
          remoteEntry.relativePath,
          'Đang gửi yêu cầu cấp lại file...',
          0,
          'CLOUD',
        );
        this.appendLog(
          'INFO',
          'RELAY_REQUEST_UPLOAD',
          `File "${remoteEntry.relativePath}" đã tự hủy trên trạm trung chuyển. Đã gửi yêu cầu máy gốc đẩy lại tạm thời.`,
        );
        return;
      }

      const dlMessage = '☁️ Đang tải file từ Google Drive...';
      tracker.resetTransfer(dlKey);
      tracker.startTransfer(dlKey, 'DOWNLOADING', remoteEntry.relativePath, expectedBytes, dlMessage, 'CLOUD');

      try {
        // Bọc `withWriteLock` để FolderWatcher bỏ qua sự kiện ghi/xóa do chính engine thực hiện, chống vòng lặp sync.
        await this.folderWatcher.withWriteLock(remoteEntry.relativePath, async () => {
          await this.downloadEntryAtomically(syncFolderPath, remoteEntry, (loaded, total) => {
            tracker.updateTransfer(
              dlKey,
              'DOWNLOADING',
              remoteEntry.relativePath,
              loaded,
              total > 0 ? total : expectedBytes,
              dlMessage,
              'CLOUD',
            );
          });
        });
      } catch (err) {
        if (isDiskSpaceError(err)) {
          const curFree = (await this.getFreeDiskBytes(syncFolderPath)) ?? 0;
          recordDiskFull(curFree, requiredBytes, remoteEntry.relativePath);
          tracker.resetTransfer(dlKey);
          tracker.completeTask(
            dlKey,
            'DOWNLOADING',
            remoteEntry.relativePath,
            'Tạm dừng tải (đầy bộ nhớ)',
            0,
            'CLOUD',
          );
          return;
        }
        throw err;
      }
      const nextSynced = Array.from(
        new Set([...(remoteEntry.syncedDevices ?? [remoteEntry.updatedBy]), deviceName]),
      );
      finalEntriesMap.set(remoteEntry.relativePath, {
        ...remoteEntry,
        syncedDevices: nextSynced,
        requestUpload: false,
      });
      downloadedPaths.push(remoteEntry.relativePath);
      cloudFilesCount += 1;
      tracker.completeTask(dlKey, 'DOWNLOADING', remoteEntry.relativePath, dlMessage, expectedBytes, 'CLOUD');
      this.appendLog(
        'SUCCESS',
        'DOWNLOAD',
        `Đã tải về "${remoteEntry.relativePath}" (từ ${remoteEntry.updatedBy}).`,
      );
    });

    if (diskFullDetected) {
      const detected: {
        availableBytes: number;
        requiredBytes: number;
        blockedPaths: string[];
      } = diskFullDetected;
      await this.reportLowDiskSpace({
        zoneId,
        zoneName: zoneNameForGuard,
        localFolderPath: syncFolderPath,
        availableBytes: detected.availableBytes,
        requiredBytes: detected.requiredBytes,
        blockedPaths: detected.blockedPaths,
        baselineCount: Object.keys(baselineHashes).length,
      });
    } else if (prevZoneAlert?.kind === 'LOW_DISK_SPACE') {
      this.clearSafetyAlert(zoneId);
      this.appendLog(
        'SUCCESS',
        'DISK_SPACE_RECOVERED',
        `💾 Đủ dung lượng trống cho vùng "${zoneNameForGuard}" — đã tự động tiếp tục tải file bình thường.`,
      );
    }

    // 4D. Upload newly added or modified local files (ưu tiên LAN Direct, chỉ đẩy Drive cho máy đang offline)
    const otherMembers = knownDevices.filter((d) => d !== deviceName);
    await this.runWithConcurrency(diff.toUpload, this.transferConcurrency, async (localEntry) => {
      const upKey = `up:${localEntry.relativePath}`;
      const expectedBytes = localEntry.size ?? 0;
      const localFullPath = path.join(syncFolderPath, ...localEntry.relativePath.split('/'));
      const prevRemote = finalEntriesMap.get(localEntry.relativePath);

      try {
        await fs.access(localFullPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          tracker.completeTask(
            upKey,
            'UPLOADING',
            localEntry.relativePath,
            'Bỏ qua file tạm đã biến mất',
            expectedBytes,
          );
          this.appendLog(
            'INFO',
            'SKIPPED_VANISHED',
            `Bỏ qua "${localEntry.relativePath}" vì file tạm đã tự đóng/xóa trước khi đẩy lên.`,
          );
          return;
        }
        throw err;
      }

      const lanDelivered: string[] = [];
      const baseSha256ForPeer =
        baselineHashes[localEntry.relativePath] ||
        (prevRemote && prevRemote.status === 'ACTIVE' && prevRemote.sha256 !== '-'
          ? prevRemote.sha256
          : '');
      if (preferredMode !== 'CLOUD_ONLY' && lanAuthSecret && zoneLanPeers.length > 0) {
        for (const peer of zoneLanPeers) {
          const lanUpMsg = `⚡ Đang gửi trực tiếp qua LAN tới ${peer.deviceName}...`;
          tracker.resetTransfer(upKey);
          tracker.startTransfer(upKey, 'UPLOADING', localEntry.relativePath, expectedBytes, lanUpMsg, 'LAN');
          try {
            const res = await uploadFileToLanPeer({
              endpoint: peer.endpoint,
              lanAuthSecret,
              zoneId,
              relativePath: localEntry.relativePath,
              localFilePath: localFullPath,
              sha256: localEntry.sha256,
              baseSha256: baseSha256ForPeer,
              modifiedAt: localEntry.modifiedAt,
              updatedBy: deviceName,
              idleTimeoutMs: this.lanIdleTimeoutMs,
              onProgress: (loaded, total) => {
                tracker.updateTransfer(
                  upKey,
                  'UPLOADING',
                  localEntry.relativePath,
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
            } else if (res.diskFull) {
              this.appendLog(
                'WARN',
                'LAN_PEER_DISK_FULL',
                `💾 Máy nhận "${peer.deviceName}" đang đầy bộ nhớ — chưa thể gửi trực tiếp "${localEntry.relativePath}" qua LAN.`,
              );
            } else if (res.conflict) {
              this.appendLog(
                'INFO',
                'LAN_CONFLICT_FALLBACK',
                `⚠️ Phát hiện xung đột tiềm ẩn tại "${localEntry.relativePath}" trên ${peer.deviceName} — chuyển qua Google Drive để tách bản sao an toàn.`,
              );
            }
          } catch {
            // Peer LAN mất kết nối/timeout -> xóa cache probe và rơi về Google Drive nếu đang ở chế độ AUTO
            this.invalidateLanProbeCache();
          }
        }
      }

      const allOtherMembersGotViaLan =
        lanDelivered.length > 0 && otherMembers.every((m) => lanDelivered.includes(m));

      if (preferredMode === 'LAN_ONLY') {
        const syncedSet = Array.from(new Set([deviceName, ...lanDelivered]));
        const alreadyIndexedSame =
          prevRemote &&
          prevRemote.status === 'ACTIVE' &&
          prevRemote.sha256 === localEntry.sha256 &&
          prevRemote.driveFileId === '-';
        finalEntriesMap.set(localEntry.relativePath, {
          ...localEntry,
          updatedBy: deviceName,
          driveFileId: '-',
          syncedDevices: syncedSet,
          requestUpload: false,
        });
        if (lanDelivered.length > 0 || !alreadyIndexedSame) {
          uploadedPaths.push(localEntry.relativePath);
        }
        if (lanDelivered.length > 0) {
          lanFilesCount += 1;
          tracker.completeTask(
            upKey,
            'UPLOADING',
            localEntry.relativePath,
            `⚡ Đã gửi qua LAN tới ${lanDelivered.join(', ')}`,
            expectedBytes,
            'LAN',
          );
          this.appendLog(
            'SUCCESS',
            'UPLOAD_LAN',
            `⚡ Đã gửi trực tiếp qua LAN "${localEntry.relativePath}" tới ${lanDelivered.join(', ')} (không qua Drive).`,
          );
        } else {
          this.lanOnlyLastSkippedAt.set(zoneId, Date.now());
          tracker.resetTransfer(upKey);
          tracker.completeTask(
            upKey,
            'UPLOADING',
            localEntry.relativePath,
            'Chờ máy cùng mạng LAN',
            expectedBytes,
            'LAN',
          );
          this.appendLog(
            'WARN',
            'LAN_ONLY_WAIT',
            `⚠️ Chế độ Chỉ LAN: chưa thấy máy nào nhận "${localEntry.relativePath}", đã cập nhật chỉ mục chờ.`,
          );
        }
        return;
      }

      if (allOtherMembersGotViaLan) {
        const syncedSet = Array.from(new Set([deviceName, ...lanDelivered]));
        finalEntriesMap.set(localEntry.relativePath, {
          ...localEntry,
          updatedBy: deviceName,
          driveFileId: '-',
          syncedDevices: syncedSet,
          requestUpload: false,
        });
        uploadedPaths.push(localEntry.relativePath);
        lanFilesCount += 1;
        tracker.completeTask(
          upKey,
          'UPLOADING',
          localEntry.relativePath,
          `⚡ Đã đồng bộ qua LAN tới ${lanDelivered.join(', ')}`,
          expectedBytes,
          'LAN',
        );
        this.appendLog(
          'SUCCESS',
          'UPLOAD_LAN',
          `⚡ Đã đồng bộ trực tiếp qua LAN "${localEntry.relativePath}" tới ${lanDelivered.join(', ')} (bỏ qua Google Drive).`,
        );
        return;
      }

      const upMessage = '☁️ Đang đẩy file lên Google Drive...';
      tracker.resetTransfer(upKey);
      tracker.startTransfer(upKey, 'UPLOADING', localEntry.relativePath, expectedBytes, upMessage, 'CLOUD');

      let driveFileId: string;
      try {
        driveFileId = await this.cloudProvider.uploadFile(
          localFullPath,
          localEntry.relativePath,
          prevRemote?.driveFileId,
          zoneId,
          (loaded, total) => {
            tracker.updateTransfer(
              upKey,
              'UPLOADING',
              localEntry.relativePath,
              loaded,
              total > 0 ? total : expectedBytes,
              upMessage,
              'CLOUD',
            );
          },
        );
      } catch (err) {
        // File tạm của phần mềm khác (Word/Excel/download...) có thể tự biến mất trước khi kịp upload -> bỏ qua an toàn thay vì làm gãy cả chu kỳ.
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          tracker.completeTask(
            upKey,
            'UPLOADING',
            localEntry.relativePath,
            'Bỏ qua file tạm đã biến mất',
            expectedBytes,
          );
          this.appendLog(
            'INFO',
            'SKIPPED_VANISHED',
            `Bỏ qua "${localEntry.relativePath}" vì file tạm đã tự đóng/xóa trước khi đẩy lên.`,
          );
          return;
        }
        throw err;
      }

      const updatedEntry: FileIndexEntry = {
        ...localEntry,
        updatedBy: deviceName,
        driveFileId,
        syncedDevices: Array.from(new Set([deviceName, ...lanDelivered])),
        requestUpload: false,
      };
      finalEntriesMap.set(localEntry.relativePath, updatedEntry);
      uploadedPaths.push(localEntry.relativePath);
      cloudFilesCount += 1;
      if (lanDelivered.length > 0) {
        lanFilesCount += 1;
      }
      tracker.completeTask(upKey, 'UPLOADING', localEntry.relativePath, upMessage, expectedBytes, 'CLOUD');
      this.appendLog('SUCCESS', 'UPLOAD', `Đã đẩy lên "${localEntry.relativePath}".`);
    });

    // 4E. Fulfill any relay re-upload requests from new/switched devices if this device holds the file locally
    for (const candidate of reuploadCandidates) {
      const entry = finalEntriesMap.get(candidate.relativePath);
      if (
        entry &&
        entry.status === 'ACTIVE' &&
        (!entry.driveFileId || entry.driveFileId === '-') &&
        entry.requestUpload
      ) {
        const localMatch = localActiveMap.get(entry.relativePath);
        if (localMatch && localMatch.sha256 === entry.sha256) {
          const reKey = `reup:${entry.relativePath}`;
          const expectedBytes = entry.size ?? 0;
          const localFullPath = path.join(syncFolderPath, ...entry.relativePath.split('/'));

          const lanDelivered: string[] = [];
          const existingSynced = new Set(entry.syncedDevices ?? []);
          if (preferredMode !== 'CLOUD_ONLY' && lanAuthSecret && zoneLanPeers.length > 0) {
            for (const peer of zoneLanPeers) {
              if (existingSynced.has(peer.deviceName)) continue;
              const lanReMsg = `⚡ Đang cấp lại qua LAN cho ${peer.deviceName}...`;
              tracker.resetTransfer(reKey);
              tracker.startTransfer(reKey, 'UPLOADING', entry.relativePath, expectedBytes, lanReMsg, 'LAN');
              try {
                const res = await uploadFileToLanPeer({
                  endpoint: peer.endpoint,
                  lanAuthSecret,
                  zoneId,
                  relativePath: entry.relativePath,
                  localFilePath: localFullPath,
                  sha256: entry.sha256,
                  baseSha256: entry.sha256,
                  modifiedAt: entry.modifiedAt,
                  updatedBy: deviceName,
                  idleTimeoutMs: this.lanIdleTimeoutMs,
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
                } else if (res.diskFull) {
                  this.appendLog(
                    'WARN',
                    'LAN_PEER_DISK_FULL',
                    `💾 Máy nhận "${peer.deviceName}" đang đầy bộ nhớ — chưa thể cấp lại "${entry.relativePath}" qua LAN.`,
                  );
                }
              } catch {
                // Fallback sang Google Drive bên dưới
                this.invalidateLanProbeCache();
              }
            }
          }

          const mergedAfterLan = Array.from(
            new Set([...(entry.syncedDevices ?? []), deviceName, ...lanDelivered]),
          );
          const allKnownNowSynced = [...knownDevicesSet].every((d) => mergedAfterLan.includes(d));

          if (allKnownNowSynced || preferredMode === 'LAN_ONLY') {
            finalEntriesMap.set(entry.relativePath, {
              ...entry,
              driveFileId: '-',
              syncedDevices: mergedAfterLan,
              requestUpload: allKnownNowSynced ? false : entry.requestUpload,
            });
            // C2: Chỉ đánh dấu đã đẩy và tăng revision khi thực sự có ít nhất 1 peer LAN nhận được file
            if (lanDelivered.length > 0) {
              uploadedPaths.push(entry.relativePath);
              lanFilesCount += 1;
            } else if (preferredMode === 'LAN_ONLY') {
              this.lanOnlyLastSkippedAt.set(zoneId, Date.now());
            }
            tracker.resetTransfer(reKey);
            tracker.completeTask(
              reKey,
              'UPLOADING',
              entry.relativePath,
              lanDelivered.length > 0 ? '⚡ Đã cấp lại file qua LAN' : 'Chờ máy cùng mạng LAN',
              lanDelivered.length > 0 ? expectedBytes : 0,
              'LAN',
            );
            continue;
          }

          const reMsg = '☁️ Đang đẩy tạm lại file cho thiết bị mới...';
          tracker.resetTransfer(reKey);
          tracker.startTransfer(reKey, 'UPLOADING', entry.relativePath, expectedBytes, reMsg, 'CLOUD');

          const reuploadedDriveId = await this.cloudProvider.uploadFile(
            localFullPath,
            entry.relativePath,
            undefined,
            zoneId,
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
          );
          finalEntriesMap.set(entry.relativePath, {
            ...entry,
            driveFileId: reuploadedDriveId,
            syncedDevices: mergedAfterLan,
            requestUpload: false,
          });
          uploadedPaths.push(entry.relativePath);
          cloudFilesCount += 1;
          tracker.completeTask(reKey, 'UPLOADING', entry.relativePath, reMsg, expectedBytes, 'CLOUD');
          this.appendLog(
            'INFO',
            'RELAY_REUPLOAD',
            `Đã đẩy tạm lại "${entry.relativePath}" lên trạm trung chuyển cho thiết bị mới.`,
          );
        }
      }
    }

    // 4F. Propagate local deletions to remote list-file.md
    for (const localDel of diff.toMarkDeletedRemotely) {
      const prevRemote = finalEntriesMap.get(localDel.relativePath);
      if (prevRemote?.driveFileId && prevRemote.driveFileId !== '-') {
        await this.cloudProvider.deleteRemoteFile(prevRemote.driveFileId);
      }

      const tombstone: FileIndexEntry = {
        relativePath: localDel.relativePath,
        sha256: '-',
        size: 0,
        modifiedAt: localDel.modifiedAt,
        status: 'DELETED',
        updatedBy: deviceName,
        driveFileId: '-',
        syncedDevices: [deviceName],
        requestUpload: false,
      };
      finalEntriesMap.set(localDel.relativePath, tombstone);
      markedDeletedRemotelyPaths.push(localDel.relativePath);
      tracker.completeTask(
        `del-remote:${localDel.relativePath}`,
        'DELETING',
        localDel.relativePath,
        'Đang đánh dấu xóa trên Cloud...',
        0,
      );
      this.appendLog(
        'INFO',
        'MARK_DELETED_REMOTE',
        `Đã đánh dấu xóa "${localDel.relativePath}" trên list-file.md.`,
      );
    }

    const latestKnownDevices = [...knownDevicesSet].sort((a, b) => a.localeCompare(b));

    // 4G. Ephemeral Relay Auto-Purge & DELETED Tombstone Cleanup once all knownDevices (>= 2) have synced!
    // Chỉ dọn khi vùng có >= 2 thiết bị đã biết để tránh trường hợp thiết bị đầu tiên tự xóa bản tạm trên Drive trước khi máy thứ hai kịp tham gia.
    if (latestKnownDevices.length >= 2) {
      for (const entry of [...finalEntriesMap.values()]) {
        const syncedList = entry.syncedDevices ?? [entry.updatedBy];
        const allKnownSynced = latestKnownDevices.every((dev) => syncedList.includes(dev));

        if (!allKnownSynced) {
          continue;
        }

        if (entry.status === 'DELETED') {
          finalEntriesMap.delete(entry.relativePath);
          relayPurgedCount += 1;
          this.appendLog(
            'INFO',
            'TOMBSTONE_PURGED',
            `🧹 Đã xóa hẳn dòng DELETED của "${entry.relativePath}" khỏi list-file.md (tất cả ${latestKnownDevices.length} thiết bị đã xóa xong).`,
          );
          continue;
        }

        if (
          entry.status === 'ACTIVE' &&
          entry.driveFileId &&
          entry.driveFileId !== '-' &&
          !entry.requestUpload
        ) {
          await this.cloudProvider.deleteRemoteFile(entry.driveFileId);
          finalEntriesMap.set(entry.relativePath, {
            ...entry,
            driveFileId: '-',
            syncedDevices: syncedList,
            requestUpload: false,
          });
          relayPurgedCount += 1;
          this.appendLog(
            'INFO',
            'RELAY_PURGED',
            `🧹 Trạm trung chuyển: Đã tự hủy bản tạm "${entry.relativePath}" trên Google Drive (tất cả ${latestKnownDevices.length} thiết bị đã nhận đủ).`,
          );
        }
      }
    }

    tracker.emitFinalizing('Đang hoàn tất và cập nhật list-file.md...');
    // 5. Finalize list-file.md & baseline hashes
    const pushedChanges =
      uploadedPaths.length > 0 ||
      markedDeletedRemotelyPaths.length > 0 ||
      conflictPaths.length > 0 ||
      requestedReuploadCount > 0;

    const shouldWriteRemote =
      pushedChanges ||
      downloadedPaths.length > 0 ||
      deletedLocallyPaths.length > 0 ||
      syncedDevicesAckChanged ||
      relayPurgedCount > 0 ||
      newDeviceJoined ||
      (!remoteExisting && finalEntriesMap.size > 0);

    // Chỉ tăng `revision` khi có thay đổi nội dung thực sự đẩy lên (`pushedChanges`),
    // còn các cập nhật ACK/dọn relay thuần túy giữ nguyên revision để tránh kích hoạt thông báo thừa.
    const nowIso = new Date().toISOString();
    const nextRevision = pushedChanges ? remoteDoc.revision + 1 : remoteDoc.revision;

    const sortedEntries = [...finalEntriesMap.values()].sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    );

    const finalDoc: ListFileDocument = {
      lastUpdatedAt: pushedChanges || relayPurgedCount > 0 ? nowIso : remoteDoc.lastUpdatedAt,
      updatedByDevice: pushedChanges ? deviceName : remoteDoc.updatedByDevice,
      revision: nextRevision,
      knownDevices: latestKnownDevices,
      entries: sortedEntries,
    };

    const preWriteCfg = shouldWriteRemote ? await this.configService.loadConfig() : null;
    const localZoneBeforeWrite = preWriteCfg
      ? (preWriteCfg.zones ?? []).find((z) => z.zoneId === zoneId)
      : undefined;
    const prevMembersSorted = [...(localZoneBeforeWrite?.memberDevices ?? [])].sort().join(',');
    const nextMembersSorted = [...latestKnownDevices].sort().join(',');

    let writtenListFileDriveId: string | null = null;
    if (shouldWriteRemote) {
      writtenListFileDriveId = await this.cloudProvider.writeRemoteListFile(finalDoc, zoneId);

      // Update zone registry only when membership or listFileDriveId actually changed
      const registryNeedsSync =
        newDeviceJoined ||
        !remoteExisting ||
        localZoneBeforeWrite?.listFileDriveId !== writtenListFileDriveId ||
        prevMembersSorted !== nextMembersSorted;

      if (
        registryNeedsSync &&
        this.cloudProvider.readZonesRegistry &&
        this.cloudProvider.writeZonesRegistry
      ) {
        try {
          const reg = await this.cloudProvider.readZonesRegistry();
          const zIdx = reg.zones.findIndex((z) => z.zoneId === zoneId);
          if (zIdx >= 0) {
            const remoteMembersSorted = [...(reg.zones[zIdx].memberDevices ?? [])].sort().join(',');
            if (
              remoteMembersSorted !== nextMembersSorted ||
              reg.zones[zIdx].listFileDriveId !== writtenListFileDriveId
            ) {
              reg.zones[zIdx].memberDevices = latestKnownDevices;
              reg.zones[zIdx].listFileDriveId = writtenListFileDriveId;
              reg.updatedAt = nowIso;
              await this.cloudProvider.writeZonesRegistry(reg);
            }
          }
        } catch {
          // Ignore registry sync error
        }
      }
    }

    const freeBeforeMetadata = await this.getFreeDiskBytes(syncFolderPath);
    if (freeBeforeMetadata !== null && freeBeforeMetadata < this.diskMinMetadataBytes) {
      this.appendLog(
        'WARN',
        'SKIP_LOCAL_METADATA_LOW_DISK',
        `💾 Bộ nhớ trống quá thấp (${formatDiskBytes(freeBeforeMetadata)}) — tạm bỏ qua ghi ${LIST_FILE_NAME} cục bộ để bảo vệ chỉ mục cũ.`,
      );
    } else {
      try {
        await this.fileIndexer.writeLocalListFile(syncFolderPath, finalDoc);
      } catch (err) {
        if (isDiskSpaceError(err)) {
          this.appendLog(
            'WARN',
            'SKIP_LOCAL_METADATA_LOW_DISK',
            `💾 Hết bộ nhớ khi ghi ${LIST_FILE_NAME} cục bộ — giữ nguyên bản cũ.`,
          );
        } else {
          throw err;
        }
      }
    }

    // Chỉ đưa vào `baselineHashes` những file mà máy này thực sự đang giữ trên đĩa (`hasFileLocally`),
    // tránh hiểu nhầm ở chu kỳ sau rằng file chưa kịp tải về đã bị người dùng xóa.
    const nextBaseline: Record<string, string> = {};
    for (const entry of finalDoc.entries) {
      const hasFileLocally = !entry.syncedDevices || entry.syncedDevices.includes(deviceName);
      if (
        entry.status === 'ACTIVE' &&
        entry.sha256 &&
        entry.sha256 !== '-' &&
        hasFileLocally
      ) {
        nextBaseline[entry.relativePath] = entry.sha256;
      }
    }

    const deletedSet = new Set(deletedLocallyPaths);
    await this.enqueueStateWrite(async () => {
      const latestPersisted = await this.loadSyncState();
      const pendingForZone = this.pendingLanBaselines.get(zoneId) ?? {};
      const mergedZoneBaseline: Record<string, string> = { ...nextBaseline };
      for (const [relPath, sha] of Object.entries(pendingForZone)) {
        if (!mergedZoneBaseline[relPath] && !deletedSet.has(relPath)) {
          mergedZoneBaseline[relPath] = sha;
        }
      }
      this.pendingLanBaselines.delete(zoneId);

      const nextZoneBaselines = {
        ...(latestPersisted.zoneBaselines ?? {}),
        [zoneId]: {
          folderPath: syncFolderPath,
          baselineHashes: mergedZoneBaseline,
          lastSyncedAt: nowIso,
        },
      };

      const isActiveZone = (cfgForGuard.activeZoneId || DEFAULT_ZONE_ID) === zoneId;
      await this.saveSyncState({
        folderPath: isActiveZone ? syncFolderPath : latestPersisted.folderPath,
        baselineHashes: isActiveZone ? mergedZoneBaseline : latestPersisted.baselineHashes,
        lastSyncedAt: nowIso,
        zoneBaselines: nextZoneBaselines,
      });
    });

    const curCfg = await this.configService.loadConfig();
    const zoneLabel =
      (curCfg.zones ?? []).find((z) => z.zoneId === zoneId)?.zoneName ?? zoneId;

    const hasNotifiableChanges =
      uploadedPaths.length > 0 ||
      markedDeletedRemotelyPaths.length > 0 ||
      conflictPaths.length > 0 ||
      downloadedPaths.length > 0 ||
      deletedLocallyPaths.length > 0;

    if (this.telegramService && hasNotifiableChanges) {
      this.telegramService.queueSyncNotification({
        deviceName,
        revision: nextRevision,
        zoneName: zoneLabel,
        uploadedPaths,
        deletedPaths: markedDeletedRemotelyPaths,
        conflictPaths,
        downloadedPaths,
        deletedLocallyPaths,
      });
    }
    const updatedZones = (curCfg.zones ?? []).map((z) =>
      z.zoneId === zoneId
        ? {
            ...z,
            listFileDriveId: writtenListFileDriveId ?? z.listFileDriveId ?? null,
            lastSyncedRevision: nextRevision,
            lastSyncedAt: nowIso,
            memberDevices: latestKnownDevices,
          }
        : z,
    );

    await this.configService.saveConfig({
      lastSyncedRevision:
        (curCfg.activeZoneId || DEFAULT_ZONE_ID) === zoneId
          ? nextRevision
          : curCfg.lastSyncedRevision,
      zones: updatedZones,
    });

    const transportUsed: ActiveTransferTransport =
      lanFilesCount > 0 && cloudFilesCount > 0
        ? 'MIXED'
        : lanFilesCount > 0
          ? 'LAN'
          : cloudFilesCount > 0
            ? 'CLOUD'
            : this.activeTransport;

    if (lanFilesCount > 0 || cloudFilesCount > 0) {
      this.activeTransport = transportUsed;
      this.emit('transferStatusChanged', await this.getTransferStatus());
    }

    return {
      reason,
      uploadedCount: uploadedPaths.length,
      downloadedCount: downloadedPaths.length,
      deletedLocallyCount: deletedLocallyPaths.length,
      markedDeletedRemotelyCount: markedDeletedRemotelyPaths.length,
      conflictsCount: conflictPaths.length,
      revision: nextRevision,
      completedAt: nowIso,
      lanFilesCount,
      cloudFilesCount,
      transportUsed,
    };
  }

  /** Tải file vào `.foldersync-tmp` rồi `rename` sang đích để đảm bảo ghi atomic (không lộ file đang tải dở cho watcher/app khác) và giữ nguyên `mtime`. */
  private async downloadEntryAtomically(
    syncFolderPath: string,
    entry: FileIndexEntry,
    onProgress?: TransferProgressCallback,
  ): Promise<void> {
    const normalizedRelPath = entry.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const tmpDir = path.join(syncFolderPath, SYNC_TMP_DIR_NAME);
    await fs.mkdir(tmpDir, { recursive: true });
    const tmpFilePath = path.join(tmpDir, `dl_${crypto.randomUUID()}.tmp`);
    const finalFilePath = path.join(syncFolderPath, ...normalizedRelPath.split('/'));

    try {
      await this.cloudProvider.downloadFile(entry.driveFileId, tmpFilePath, onProgress);
      await fs.mkdir(path.dirname(finalFilePath), { recursive: true });
      await fs.rename(tmpFilePath, finalFilePath);

      const mtimeDate = new Date(entry.modifiedAt);
      if (!Number.isNaN(mtimeDate.getTime())) {
        await fs.utimes(finalFilePath, mtimeDate, mtimeDate);
      }
    } catch (err) {
      await fs.rm(tmpFilePath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  private appendLog(level: SyncLogLevel, action: string, message: string): void {
    const entry: SyncLogEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      level,
      action,
      message,
    };
    this.logs.unshift(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.length = this.maxLogs;
    }
    this.emit('logAdded', entry);
  }

  /** Đọc trạng thái baseline từ `sync-state.json`; trả về state rỗng nếu chưa tồn tại hoặc file bị hỏng. */
  private async loadSyncState(): Promise<PersistedSyncState> {
    try {
      const raw = await fs.readFile(this.stateFilePath, 'utf-8');
      return JSON.parse(raw) as PersistedSyncState;
    } catch {
      return {
        folderPath: null,
        baselineHashes: {},
        lastSyncedAt: null,
      };
    }
  }

  /** Ghi `sync-state.json` theo cơ chế atomic (ghi file `.tmp` rồi `rename`) để tránh hỏng dữ liệu khi mất điện/tắt đột ngột. */
  private async saveSyncState(state: PersistedSyncState): Promise<void> {
    await fs.mkdir(path.dirname(this.stateFilePath), { recursive: true });
    const tmp = `${this.stateFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8');
      await fs.rename(tmp, this.stateFilePath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }
}
