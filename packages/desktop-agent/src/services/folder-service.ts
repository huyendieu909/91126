/**
 * Dịch vụ quản lý hệ thống tệp cục bộ: duyệt thư mục, tạo thư mục mới,
 * chuyển đổi thư mục đồng bộ và xử lý dữ liệu sẵn có (gộp, cô lập sao lưu, tạo thư mục con).
 */
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import {
  GIT_DIR_NAME,
  LIST_FILE_NAME,
  UNSYNCED_BACKUP_DIR_NAME,
  isInternalSyncArtifactName,
  shouldIgnoreSyncEntryName,
  type DirectoryBrowseResult,
  type DirectoryEntry,
  type ExistingDataStrategy,
  type SwitchFolderMode,
  type SwitchFolderResult,
} from '@foldersync/shared';
import type { ConfigService } from './config-service.js';

/** Sự kiện phát ra khi thư mục đồng bộ chính của thiết bị được chuyển đổi */
export interface FolderChangedEvent {
  previousPath: string | null;
  newPath: string;
  mode: SwitchFolderMode;
  copiedFilesCount: number;
  existingDataStrategy?: ExistingDataStrategy;
  isolatedFilesCount?: number;
  isolatedBackupPath?: string | null;
}

/**
 * Cung cấp các thao tác duyệt và chuyển đổi thư mục đồng bộ an toàn trên hệ điều hành.
 */
export class FolderService extends EventEmitter {
  constructor(private readonly configService: ConfigService) {
    super();
  }

  /** Liệt kê các thư mục gốc khả dụng theo hệ điều hành (ổ đĩa Windows, `/`, home, hoặc bộ nhớ Android) */
  public async getSystemRoots(): Promise<string[]> {
    const roots: string[] = [];
    const home = os.homedir();

    if (process.platform === 'win32') {
      const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZ';
      for (const ch of letters) {
        const drive = `${ch}:\\`;
        try {
          await fs.access(drive, fsConstants.R_OK);
          roots.push(drive);
        } catch {
          // Drive not mounted
        }
      }
    } else {
      roots.push('/');
      if (home && !roots.includes(home)) {
        roots.push(home);
      }
      const androidShared = '/storage/emulated/0';
      try {
        await fs.access(androidShared, fsConstants.R_OK);
        if (!roots.includes(androidShared)) {
          roots.push(androidShared);
        }
      } catch {
        // Not on Android
      }
    }

    return roots;
  }

  /** Liệt kê các thư mục con và ước lượng số file có thể đồng bộ trong `targetPath` */
  public async listDirectories(targetPath?: string): Promise<DirectoryBrowseResult> {
    const resolvedPath = path.resolve(targetPath && targetPath.trim() ? targetPath : os.homedir());
    await fs.access(resolvedPath, fsConstants.R_OK);

    const entries = await fs.readdir(resolvedPath, { withFileTypes: true });
    const directories: DirectoryEntry[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (isInternalSyncArtifactName(entry.name)) continue;
      directories.push({
        name: entry.name,
        path: path.join(resolvedPath, entry.name),
      });
    }

    directories.sort((a, b) => a.name.localeCompare(b.name));

    const existingFilesCount = await this.countExistingSyncableFiles(resolvedPath, {
      maxCount: 100,
      maxDepth: 2,
      skipHiddenAndHeavy: true,
    });
    const parsed = path.parse(resolvedPath);
    const parentPath = parsed.root === resolvedPath ? null : path.dirname(resolvedPath);
    const roots = await this.getSystemRoots();

    return {
      currentPath: resolvedPath,
      parentPath,
      roots,
      directories,
      existingFilesCount,
    };
  }

  /** Tạo thư mục mới (hỗ trợ đệ quy) và kiểm tra quyền đọc/ghi */
  public async createDirectory(targetPath: string): Promise<string> {
    if (!targetPath || !targetPath.trim()) {
      throw new Error('Đường dẫn thư mục không được để trống.');
    }
    const resolved = path.resolve(targetPath);
    await fs.mkdir(resolved, { recursive: true });
    await fs.access(resolved, fsConstants.R_OK | fsConstants.W_OK);
    return resolved;
  }

  /**
   * Chuyển thư mục đồng bộ sang vị trí mới, áp dụng chiến lược xử lý dữ liệu cũ
   * (`MERGE_ALL`, `ISOLATE_BACKUP`, `CREATE_SUBFOLDER`) và phát sự kiện `folderChanged`.
   */
  public async switchSyncFolder(
    newPathInput: string,
    mode: SwitchFolderMode = 'POINT_ONLY',
    existingDataStrategy: ExistingDataStrategy = 'MERGE_ALL',
    options?: { skipConfigSave?: boolean },
  ): Promise<SwitchFolderResult> {
    if (!newPathInput || !newPathInput.trim()) {
      throw new Error('Đường dẫn thư mục đồng bộ không được để trống.');
    }

    const rawResolved = path.resolve(newPathInput);
    const newPath =
      existingDataStrategy === 'CREATE_SUBFOLDER'
        ? path.join(rawResolved, 'FolderSync')
        : rawResolved;

    const currentConfig = await this.configService.loadConfig();
    const previousPath = currentConfig.syncFolderPath
      ? path.resolve(currentConfig.syncFolderPath)
      : null;

    // Chặn trường hợp copy đệ quy vô tận khi thư mục đích nằm lồng bên trong thư mục nguồn
    if (
      mode === 'COPY_EXISTING' &&
      previousPath &&
      previousPath !== newPath &&
      newPath.startsWith(previousPath + path.sep)
    ) {
      throw new Error(
        'Không thể chọn thư mục mới nằm bên trong thư mục đồng bộ cũ khi ở chế độ copy dữ liệu.',
      );
    }

    await fs.mkdir(newPath, { recursive: true });
    await fs.access(newPath, fsConstants.R_OK | fsConstants.W_OK);

    let isolatedFilesCount = 0;
    let isolatedBackupPath: string | null = null;

    if (existingDataStrategy === 'ISOLATE_BACKUP') {
      const iso = await this.isolateExistingFiles(newPath);
      isolatedFilesCount = iso.movedFilesCount;
      isolatedBackupPath = iso.backupDir;
    }

    let copiedFilesCount = 0;

    if (mode === 'COPY_EXISTING' && previousPath && previousPath !== newPath) {
      const prevExists = await this.directoryExists(previousPath);
      if (prevExists) {
        copiedFilesCount = await this.copyDirectoryRecursive(previousPath, newPath);
      }
    }

    if (!options?.skipConfigSave) {
      await this.configService.saveConfig({ syncFolderPath: newPath });
    }

    const result: SwitchFolderResult = {
      previousPath,
      newPath,
      mode,
      copiedFilesCount,
      existingDataStrategy,
      isolatedFilesCount,
      isolatedBackupPath,
    };

    if (!options?.skipConfigSave) {
      this.emit('folderChanged', result satisfies FolderChangedEvent);
    }
    return result;
  }

  /** Đếm số lượng file hợp lệ (có giới hạn độ sâu/số lượng khi duyệt UI để tránh treo với thư mục hệ thống) */
  public async countExistingSyncableFiles(
    dirPath: string,
    options?: {
      maxCount?: number;
      maxDepth?: number;
      currentDepth?: number;
      skipHiddenAndHeavy?: boolean;
    },
  ): Promise<number> {
    const maxCount = options?.maxCount ?? Number.POSITIVE_INFINITY;
    const maxDepth = options?.maxDepth ?? Number.POSITIVE_INFINITY;
    const currentDepth = options?.currentDepth ?? 0;
    const skipHiddenAndHeavy = options?.skipHiddenAndHeavy ?? false;

    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      let count = 0;
      for (const entry of entries) {
        if (count >= maxCount) break;
        if (shouldIgnoreSyncEntryName(entry.name, { ignoreListFile: true })) {
          continue;
        }
        if (
          skipHiddenAndHeavy &&
          (entry.name.startsWith('.') ||
            entry.name === 'node_modules' ||
            entry.name === 'proc' ||
            entry.name === 'sys' ||
            entry.name === 'dev')
        ) {
          continue;
        }
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          if (currentDepth < maxDepth) {
            count += await this.countExistingSyncableFiles(fullPath, {
              maxCount: maxCount - count,
              maxDepth,
              currentDepth: currentDepth + 1,
              skipHiddenAndHeavy,
            });
          }
        } else if (entry.isFile()) {
          count += 1;
        }
      }
      return count;
    } catch {
      return 0;
    }
  }

  /** Di chuyển toàn bộ file sẵn có vào `.unsynced_local_backup/<timestamp>` để cô lập trước khi đồng bộ */
  private async isolateExistingFiles(
    targetDir: string,
  ): Promise<{ movedFilesCount: number; backupDir: string | null }> {
    const entries = await fs.readdir(targetDir, { withFileTypes: true });
    const movable = entries.filter(
      (e) =>
        !isInternalSyncArtifactName(e.name) &&
        e.name !== LIST_FILE_NAME &&
        e.name !== GIT_DIR_NAME,
    );

    if (movable.length === 0) {
      return { movedFilesCount: 0, backupDir: null };
    }

    const movedFilesCount = await this.countExistingSyncableFiles(targetDir);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupDir = path.join(targetDir, UNSYNCED_BACKUP_DIR_NAME, stamp);
    await fs.mkdir(backupDir, { recursive: true });

    for (const entry of movable) {
      const src = path.join(targetDir, entry.name);
      const dest = path.join(backupDir, entry.name);
      await fs.rename(src, dest);
    }

    return { movedFilesCount, backupDir };
  }

  private async directoryExists(dirPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(dirPath);
      return stat.isDirectory();
    } catch {
      return false;
    }
  }

  /** Sao chép đệ quy dữ liệu sang thư mục mới, bỏ qua các thư mục tạm nội bộ của FolderSync */
  private async copyDirectoryRecursive(srcDir: string, destDir: string): Promise<number> {
    await fs.mkdir(destDir, { recursive: true });
    const entries = await fs.readdir(srcDir, { withFileTypes: true });
    let count = 0;

    for (const entry of entries) {
      if (isInternalSyncArtifactName(entry.name)) continue;

      const srcFullPath = path.join(srcDir, entry.name);
      const destFullPath = path.join(destDir, entry.name);

      if (entry.isDirectory()) {
        count += await this.copyDirectoryRecursive(srcFullPath, destFullPath);
      } else if (entry.isFile()) {
        await fs.copyFile(srcFullPath, destFullPath);
        count += 1;
      }
    }

    return count;
  }
}
