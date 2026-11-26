/**
 * Bộ theo dõi thay đổi hệ thống tệp theo thời gian thực (dựa trên chokidar) cho tất cả Vùng Đồng Bộ.
 * Tích hợp cơ chế debounce, hàng đợi chuyển thư mục tuần tự và khóa Anti-Loop (`withWriteLock`)
 * để tránh tự kích hoạt lại khi chính tiến trình đồng bộ vừa ghi file xuống đĩa.
 */
import path from 'node:path';
import { EventEmitter } from 'node:events';
import chokidar, { type FSWatcher } from 'chokidar';
import type { ListFileDocument } from '@foldersync/shared';
import type { ConfigService } from './config-service.js';
import type { FolderChangedEvent, FolderService } from './folder-service.js';
import { FileIndexer } from './file-indexer.js';

/** Sự kiện phát ra khi `list-file.md` cục bộ thay đổi sau một lần quét */
export interface IndexUpdatedEvent {
  folderPath: string;
  zoneId?: string;
  document: ListFileDocument;
}

/** Sự kiện phát ra khi thư mục cục bộ của một vùng không còn tồn tại trên đĩa */
export interface FolderMissingEvent {
  folderPath: string;
  zoneId?: string;
}

/** Tùy chọn cấu hình độ trễ gom sự kiện (debounce) và thời gian giữ khóa Anti-Loop */
export interface FolderWatcherOptions {
  debounceMs?: number;
  lockHoldMs?: number;
}

/**
 * Giám sát thư mục của Vùng đang active và các Vùng phụ đang tham gia (`joined: true`).
 */
export class FolderWatcher extends EventEmitter {
  private watcher: FSWatcher | null = null;
  private currentWatchedFolder: string | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private isScanning = false;
  private pendingRescan = false;
  /** Các watcher bổ sung cho những vùng đang tham gia nhưng không phải vùng active (resolvedPath -> { zoneId, watcher, timer }) */
  private readonly extraZoneWatchers = new Map<
    string,
    { zoneId: string; watcher: FSWatcher; timer: NodeJS.Timeout | null }
  >();
  private readonly reportedMissingFolders = new Set<string>();
  /** Hàng đợi tuần tự hóa thao tác chuyển thư mục để tránh xung đột đóng/mở chokidar */
  private switchQueue: Promise<ListFileDocument> = Promise.resolve({
    lastUpdatedAt: new Date(0).toISOString(),
    updatedByDevice: 'None',
    revision: 0,
    entries: [],
  });

  private readonly debounceMs: number;
  private readonly lockHoldMs: number;
  /** Bản đồ đường dẫn tương đối chuẩn hóa -> mốc thời gian hết hạn khóa Anti-Loop (ms) */
  private readonly writeLocks = new Map<string, number>();

  private readonly onFolderChangedBound: (evt: FolderChangedEvent) => void;

  constructor(
    private readonly configService: ConfigService,
    private readonly folderService: FolderService,
    private readonly fileIndexer: FileIndexer = new FileIndexer(),
    options: FolderWatcherOptions = {},
  ) {
    super();
    this.debounceMs = options.debounceMs ?? 400;
    this.lockHoldMs = options.lockHoldMs ?? 600;

    this.onFolderChangedBound = (evt: FolderChangedEvent) => {
      void this.switchWatchedFolder(evt.newPath);
    };
    this.folderService.on('folderChanged', this.onFolderChangedBound);
  }

  /** Trả về đường dẫn thư mục chính đang được theo dõi */
  public getWatchedFolder(): string | null {
    return this.currentWatchedFolder;
  }

  /** Khởi động watcher cho thư mục chính và toàn bộ các vùng đang tham gia */
  public async start(): Promise<void> {
    const cfg = await this.configService.loadConfig();
    if (cfg.syncFolderPath && cfg.syncFolderPath.trim()) {
      await this.switchWatchedFolder(cfg.syncFolderPath);
    }
    await this.syncWatchedZones();
  }

  /** Dừng toàn bộ watcher và hủy lắng nghe sự kiện chuyển thư mục */
  public async stop(): Promise<void> {
    this.folderService.off('folderChanged', this.onFolderChangedBound);
    await this.switchQueue.catch(() => undefined);
    await this.closeCurrentWatcher();
    await this.closeAllExtraWatchers();
  }

  /**
   * Đồng bộ các bộ theo dõi chokidar cho TẤT CẢ các Vùng đang tham gia (joined: true)
   */
  public async syncWatchedZones(): Promise<void> {
    await this.switchQueue.catch(() => undefined);
    const cfg = await this.configService.loadConfig();
    const activeResolved = this.currentWatchedFolder
      ? path.resolve(this.currentWatchedFolder)
      : cfg.syncFolderPath
        ? path.resolve(cfg.syncFolderPath)
        : null;

    const desiredExtra = new Map<string, string>(); // resolvedPath -> zoneId
    for (const z of cfg.zones ?? []) {
      if (z.joined && z.localFolderPath && z.localFolderPath.trim()) {
        const resPath = path.resolve(z.localFolderPath);
        if (resPath !== activeResolved) {
          desiredExtra.set(resPath, z.zoneId);
        }
      }
    }

    // Close removed/left extra watchers
    for (const [resPath, entry] of [...this.extraZoneWatchers.entries()]) {
      if (!desiredExtra.has(resPath)) {
        if (entry.timer) clearTimeout(entry.timer);
        this.extraZoneWatchers.delete(resPath);
        await entry.watcher.close();
      }
    }

    // Start new extra watchers for joined zones
    for (const [resPath, zoneId] of desiredExtra.entries()) {
      const exists = await this.fileIndexer.directoryExists(resPath);
      if (!exists) {
        const stale = this.extraZoneWatchers.get(resPath);
        if (stale) {
          if (stale.timer) clearTimeout(stale.timer);
          this.extraZoneWatchers.delete(resPath);
          await stale.watcher.close().catch(() => undefined);
        }
        if (!this.reportedMissingFolders.has(resPath)) {
          this.reportedMissingFolders.add(resPath);
          this.emit('folderMissing', {
            folderPath: resPath,
            zoneId,
          } satisfies FolderMissingEvent);
        }
        continue;
      }
      this.reportedMissingFolders.delete(resPath);

      if (this.extraZoneWatchers.has(resPath)) {
        this.extraZoneWatchers.get(resPath)!.zoneId = zoneId;
        continue;
      }

      const watcher = chokidar.watch(resPath, {
        ignoreInitial: true,
        persistent: true,
        ignored: (targetPath: string) => {
          if (targetPath === resPath) return false;
          const rel = path.relative(resPath, targetPath).replace(/\\/g, '/');
          return this.fileIndexer.shouldIgnoreRelativePath(rel);
        },
      });

      const holder: { zoneId: string; watcher: FSWatcher; timer: NodeJS.Timeout | null } = {
        zoneId,
        watcher,
        timer: null,
      };
      this.extraZoneWatchers.set(resPath, holder);

      const onExtraFsEvent = (affectedPath: string) => {
        const isRoot = path.resolve(affectedPath) === resPath;
        if (!isRoot) {
          const rel = path.relative(resPath, affectedPath).replace(/\\/g, '/');
          if (this.fileIndexer.shouldIgnoreRelativePath(rel)) return;
          if (this.isPathLocked(rel)) return;
        }

        if (holder.timer) clearTimeout(holder.timer);
        holder.timer = setTimeout(() => {
          holder.timer = null;
          void (async () => {
            if (!(await this.fileIndexer.directoryExists(resPath))) {
              if (holder.timer) clearTimeout(holder.timer);
              this.extraZoneWatchers.delete(resPath);
              await holder.watcher.close().catch(() => undefined);
              if (!this.reportedMissingFolders.has(resPath)) {
                this.reportedMissingFolders.add(resPath);
                this.emit('folderMissing', {
                  folderPath: resPath,
                  zoneId: holder.zoneId,
                } satisfies FolderMissingEvent);
              }
              return;
            }
            const latestCfg = await this.configService.loadConfig();
            try {
              const { doc, changed } = await this.fileIndexer.scanAndSyncLocalListFile(
                resPath,
                latestCfg.deviceName,
                { createIfMissing: false },
              );
              if (changed) {
                this.emit('indexUpdated', {
                  folderPath: resPath,
                  zoneId: holder.zoneId,
                  document: doc,
                } satisfies IndexUpdatedEvent);
              }
            } catch (err) {
              if ((err as NodeJS.ErrnoException)?.code === 'MISSING_LOCAL_FOLDER') {
                this.extraZoneWatchers.delete(resPath);
                await holder.watcher.close().catch(() => undefined);
                if (!this.reportedMissingFolders.has(resPath)) {
                  this.reportedMissingFolders.add(resPath);
                  this.emit('folderMissing', {
                    folderPath: resPath,
                    zoneId: holder.zoneId,
                  } satisfies FolderMissingEvent);
                }
              }
            }
          })();
        }, this.debounceMs);
      };

      watcher.on('add', onExtraFsEvent);
      watcher.on('change', onExtraFsEvent);
      watcher.on('unlink', onExtraFsEvent);
      watcher.on('unlinkDir', onExtraFsEvent);

      await new Promise<void>((resolve) => {
        watcher.once('ready', () => resolve());
      });
    }
  }

  /** Gắn lại watcher cho một vùng cụ thể sau khi người dùng khôi phục hoặc chọn lại thư mục */
  public async reattachZoneWatcher(zoneId: string, folderPath: string): Promise<void> {
    const resolved = path.resolve(folderPath);
    this.reportedMissingFolders.delete(resolved);

    const existingExtra = this.extraZoneWatchers.get(resolved);
    if (existingExtra) {
      if (existingExtra.timer) clearTimeout(existingExtra.timer);
      this.extraZoneWatchers.delete(resolved);
      await existingExtra.watcher.close().catch(() => undefined);
    }

    const cfg = await this.configService.loadConfig();
    const activeZoneId = cfg.activeZoneId || 'default-zone';
    const isActiveFolder =
      (this.currentWatchedFolder && path.resolve(this.currentWatchedFolder) === resolved) ||
      activeZoneId === zoneId;

    if (isActiveFolder) {
      await this.switchWatchedFolder(resolved);
    }
    await this.syncWatchedZones();
  }

  /** Đưa yêu cầu chuyển thư mục theo dõi vào hàng đợi tuần tự để tránh race condition */
  public switchWatchedFolder(newFolderPath: string): Promise<ListFileDocument> {
    const nextOp = this.switchQueue
      .catch(() => undefined)
      .then(() => this.performSwitchWatchedFolder(newFolderPath));
    this.switchQueue = nextOp;
    return nextOp;
  }

  private async performSwitchWatchedFolder(newFolderPath: string): Promise<ListFileDocument> {
    const resolved = path.resolve(newFolderPath);
    await this.closeCurrentWatcher();

    this.currentWatchedFolder = resolved;
    const doc = await this.triggerScanNow();
    if (!(await this.fileIndexer.directoryExists(resolved))) {
      return doc;
    }
    this.reportedMissingFolders.delete(resolved);

    const watcher = chokidar.watch(resolved, {
      ignoreInitial: true,
      persistent: true,
      ignored: (targetPath: string) => {
        if (targetPath === resolved) return false;
        const rel = path.relative(resolved, targetPath).replace(/\\/g, '/');
        return this.fileIndexer.shouldIgnoreRelativePath(rel);
      },
    });

    this.watcher = watcher;

    const handleFsEvent = (affectedPath: string) => {
      if (!this.currentWatchedFolder) return;
      const isRoot = path.resolve(affectedPath) === path.resolve(this.currentWatchedFolder);
      if (!isRoot) {
        const rel = path.relative(this.currentWatchedFolder, affectedPath).replace(/\\/g, '/');
        if (this.fileIndexer.shouldIgnoreRelativePath(rel)) return;
        if (this.isPathLocked(rel)) return;
      }

      this.scheduleDebouncedScan();
    };

    watcher.on('add', handleFsEvent);
    watcher.on('change', handleFsEvent);
    watcher.on('unlink', handleFsEvent);
    watcher.on('unlinkDir', handleFsEvent);

    await new Promise<void>((resolve) => {
      watcher.once('ready', () => resolve());
    });

    this.emit('watcherReady', { folderPath: resolved, document: doc });
    return doc;
  }

  /**
   * Thực thi tác vụ ghi file đồng bộ từ máy khác với cơ chế khóa Anti-Loop
   * để FolderWatcher không bắn sự kiện ngược lại.
   */
  public async withWriteLock<T>(relativePath: string, fn: () => Promise<T>): Promise<T> {
    const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    // Giữ khóa vô hạn trong lúc đang ghi file, sau đó gia hạn thêm lockHoldMs để bỏ qua sự kiện FS đến trễ
    this.writeLocks.set(normalized, Number.MAX_SAFE_INTEGER);
    try {
      return await fn();
    } finally {
      this.writeLocks.set(normalized, Date.now() + this.lockHoldMs);
    }
  }

  /** Kiểm tra đường dẫn có đang nằm trong thời gian khóa Anti-Loop hay không */
  public isPathLocked(relativePath: string): boolean {
    const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const expiry = this.writeLocks.get(normalized);
    if (!expiry) return false;
    if (Date.now() <= expiry) {
      return true;
    }
    this.writeLocks.delete(normalized);
    return false;
  }

  /** Quét lại thư mục chính ngay lập tức; nếu đang quét dở thì đánh dấu chạy bù sau khi xong */
  public async triggerScanNow(): Promise<ListFileDocument> {
    if (!this.currentWatchedFolder) {
      const cfg = await this.configService.loadConfig();
      if (!cfg.syncFolderPath) {
        return {
          lastUpdatedAt: new Date(0).toISOString(),
          updatedByDevice: cfg.deviceName,
          revision: 0,
          entries: [],
        };
      }
      this.currentWatchedFolder = path.resolve(cfg.syncFolderPath);
    }

    if (this.isScanning) {
      this.pendingRescan = true;
      return this.fileIndexer.readLocalListFile(this.currentWatchedFolder);
    }

    this.isScanning = true;
    try {
      const cfg = await this.configService.loadConfig();
      const folderPath = this.currentWatchedFolder;
      const exists = await this.fileIndexer.directoryExists(folderPath);
      if (!exists) {
        await this.closeCurrentWatcher();
        if (!this.reportedMissingFolders.has(folderPath)) {
          this.reportedMissingFolders.add(folderPath);
          this.emit('folderMissing', { folderPath } satisfies FolderMissingEvent);
        }
        return {
          lastUpdatedAt: new Date(0).toISOString(),
          updatedByDevice: cfg.deviceName,
          revision: 0,
          entries: [],
        };
      }
      this.reportedMissingFolders.delete(folderPath);

      const { doc, changed } = await this.fileIndexer.scanAndSyncLocalListFile(
        folderPath,
        cfg.deviceName,
        { createIfMissing: false },
      );

      if (changed) {
        this.emit('indexUpdated', {
          folderPath,
          document: doc,
        } satisfies IndexUpdatedEvent);
      }

      return doc;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'MISSING_LOCAL_FOLDER') {
        const cfg = await this.configService.loadConfig();
        const folderPath = this.currentWatchedFolder;
        await this.closeCurrentWatcher();
        if (folderPath && !this.reportedMissingFolders.has(folderPath)) {
          this.reportedMissingFolders.add(folderPath);
          this.emit('folderMissing', { folderPath } satisfies FolderMissingEvent);
        }
        return {
          lastUpdatedAt: new Date(0).toISOString(),
          updatedByDevice: cfg.deviceName,
          revision: 0,
          entries: [],
        };
      }
      throw err;
    } finally {
      this.isScanning = false;
      if (this.pendingRescan) {
        this.pendingRescan = false;
        void this.triggerScanNow();
      }
    }
  }

  /** Gom nhiều sự kiện hệ thống tệp liên tiếp thành một lần quét sau `debounceMs` */
  private scheduleDebouncedScan(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.triggerScanNow();
    }, this.debounceMs);
  }

  private async closeCurrentWatcher(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.watcher) {
      const w = this.watcher;
      this.watcher = null;
      await w.close();
    }
  }

  private async closeAllExtraWatchers(): Promise<void> {
    for (const entry of this.extraZoneWatchers.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      await entry.watcher.close();
    }
    this.extraZoneWatchers.clear();
  }
}
