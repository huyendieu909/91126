/**
 * Dịch vụ quét thư mục đồng bộ, tính mã băm SHA-256, quản lý bảng chỉ mục `list-file.md` cục bộ
 * và tạo bản sao lưu khi xảy ra xung đột (conflict).
 */
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  LIST_FILE_NAME,
  SYNC_TMP_DIR_NAME,
  parseListFile,
  serializeListFile,
  shouldIgnoreSyncRelativePath,
  type FileIndexEntry,
  type ListFileDocument,
} from '@foldersync/shared';

/**
 * Đọc, lập chỉ mục và cập nhật file `list-file.md` trên ổ cứng cục bộ.
 */
export class FileIndexer {
  /** Kiểm tra đường dẫn tương đối có thuộc danh sách bỏ qua (file tạm, `.git`, `list-file.md`...) hay không */
  public shouldIgnoreRelativePath(relativePath: string): boolean {
    return shouldIgnoreSyncRelativePath(relativePath);
  }

  /** Tính mã băm SHA-256 dạng hex bằng stream để không tốn nhiều RAM với file lớn */
  public async computeFileSha256(filePath: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', (err) => reject(err));
    });
  }

  /** Đọc và phân tích `list-file.md` cục bộ; trả về document rỗng nếu chưa có file */
  public async readLocalListFile(syncFolderPath: string): Promise<ListFileDocument> {
    const listFilePath = path.join(syncFolderPath, LIST_FILE_NAME);
    try {
      const content = await fs.readFile(listFilePath, 'utf-8');
      return parseListFile(content);
    } catch {
      return {
        lastUpdatedAt: new Date(0).toISOString(),
        updatedByDevice: 'None',
        revision: 0,
        entries: [],
      };
    }
  }

  /** Ghi `list-file.md` qua file tạm trong `.sync_tmp` rồi rename để đảm bảo nguyên tử */
  public async writeLocalListFile(
    syncFolderPath: string,
    doc: ListFileDocument,
  ): Promise<void> {
    const tmpDir = path.join(syncFolderPath, SYNC_TMP_DIR_NAME);
    await fs.mkdir(tmpDir, { recursive: true });

    const tmpFile = path.join(tmpDir, `list-file.${process.pid}.${crypto.randomUUID()}.tmp`);
    const targetFile = path.join(syncFolderPath, LIST_FILE_NAME);
    const markdown = serializeListFile(doc);

    try {
      await fs.writeFile(tmpFile, markdown, 'utf-8');
      await fs.rename(tmpFile, targetFile);
    } catch (err) {
      await fs.rm(tmpFile, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  /** Kiểm tra đường dẫn có tồn tại và là thư mục hợp lệ hay không */
  public async directoryExists(targetPath: string): Promise<boolean> {
    try {
      const st = await fs.stat(targetPath);
      return st.isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Quét toàn bộ thư mục đồng bộ, đối chiếu với `list-file.md` cũ để phát hiện file mới/sửa/xóa
   * và cập nhật lại `list-file.md` cục bộ nếu có thay đổi.
   */
  public async scanAndSyncLocalListFile(
    syncFolderPath: string,
    deviceName: string,
    options?: { createIfMissing?: boolean; writeLocalList?: boolean },
  ): Promise<{ doc: ListFileDocument; changed: boolean }> {
    const createIfMissing = options?.createIfMissing !== false;
    const writeLocalList = options?.writeLocalList !== false;

    if (createIfMissing) {
      await fs.mkdir(syncFolderPath, { recursive: true });
    } else if (!(await this.directoryExists(syncFolderPath))) {
      const err = new Error(
        `Thư mục đồng bộ không tồn tại: "${syncFolderPath}".`,
      ) as NodeJS.ErrnoException;
      err.code = 'MISSING_LOCAL_FOLDER';
      throw err;
    }

    const listFilePath = path.join(syncFolderPath, LIST_FILE_NAME);
    const listFileExisted = await this.fileExists(listFilePath);

    const existingDoc = await this.readLocalListFile(syncFolderPath);
    const existingMap = new Map<string, FileIndexEntry>();
    for (const entry of existingDoc.entries) {
      existingMap.set(entry.relativePath, entry);
    }

    const diskRelativePaths = await this.walkDirectory(syncFolderPath, syncFolderPath);
    const seenOnDisk = new Set<string>(diskRelativePaths);

    const nextEntries: FileIndexEntry[] = [];
    let changed = false;

    for (const relPath of diskRelativePaths) {
      const fullPath = path.join(syncFolderPath, ...relPath.split('/'));
      let stat;
      try {
        stat = await fs.stat(fullPath);
      } catch {
        // File disappeared during scan
        continue;
      }
      if (!stat.isFile()) continue;

      const size = stat.size;
      const modifiedAt = new Date(Math.floor(stat.mtimeMs)).toISOString();
      const prev = existingMap.get(relPath);

      // Nhánh nhanh: bỏ qua tính lại SHA-256 nếu kích thước và thời gian sửa không đổi
      if (
        prev &&
        prev.status === 'ACTIVE' &&
        prev.size === size &&
        prev.modifiedAt === modifiedAt &&
        prev.sha256 &&
        prev.sha256 !== '-'
      ) {
        nextEntries.push(prev);
        continue;
      }

      let sha256: string;
      try {
        sha256 = await this.computeFileSha256(fullPath);
      } catch {
        // File vừa bị xóa ngay giữa lúc stat và lúc mở stream đọc
        continue;
      }

      if (prev && prev.status === 'ACTIVE' && prev.sha256 === sha256) {
        // Nội dung vẫn y hệt dù mtime bị chạm vào -> chỉ cập nhật metadata, không tăng revision
        nextEntries.push({
          ...prev,
          size,
          modifiedAt,
        });
        continue;
      }

      // File mới hoặc nội dung đã thay đổi -> đánh dấu changed để tăng revision
      changed = true;
      nextEntries.push({
        relativePath: relPath,
        sha256,
        size,
        modifiedAt,
        status: 'ACTIVE',
        updatedBy: deviceName,
        driveFileId: '-',
        syncedDevices: [deviceName],
      });
    }

    // Xử lý các file đã biến mất trên đĩa thành Tombstone (DELETED)
    const nowIso = new Date().toISOString();
    for (const [relPath, prev] of existingMap.entries()) {
      if (seenOnDisk.has(relPath)) continue;

      if (prev.status === 'ACTIVE') {
        if (prev.syncedDevices && !prev.syncedDevices.includes(deviceName)) {
          // File chưa được tải về máy này (đang chờ trạm trung chuyển đẩy lại) -> không đánh dấu xóa
          continue;
        }
        changed = true;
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
        // Đã là tombstone DELETED từ trước -> giữ nguyên để đồng bộ trạng thái xóa
        nextEntries.push(prev);
      }
    }

    nextEntries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    const nextDoc: ListFileDocument = {
      lastUpdatedAt: changed ? nowIso : existingDoc.lastUpdatedAt,
      updatedByDevice: changed ? deviceName : existingDoc.updatedByDevice,
      revision: changed ? existingDoc.revision + 1 : existingDoc.revision,
      entries: nextEntries,
    };

    if (writeLocalList && (changed || !listFileExisted)) {
      await this.writeLocalListFile(syncFolderPath, nextDoc);
    }

    return { doc: nextDoc, changed };
  }

  /**
   * Đổi tên bản bị xung đột thành <tên_file>.conflict-<tên_máy><ext> để bảo toàn dữ liệu 100%
   */
  public async createConflictBackup(
    syncFolderPath: string,
    relativePath: string,
    sourceDeviceName: string,
  ): Promise<string> {
    const normalizedRel = relativePath.replace(/\\/g, '/');
    const fullPath = path.join(syncFolderPath, ...normalizedRel.split('/'));
    const parsed = path.parse(fullPath);
    const safeDevice = sourceDeviceName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'device';

    let conflictFileName = `${parsed.name}.conflict-${safeDevice}${parsed.ext}`;
    let conflictFullPath = path.join(parsed.dir, conflictFileName);

    if (await this.fileExists(conflictFullPath)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      conflictFileName = `${parsed.name}.conflict-${safeDevice}-${stamp}${parsed.ext}`;
      conflictFullPath = path.join(parsed.dir, conflictFileName);
    }

    await fs.copyFile(fullPath, conflictFullPath);
    const conflictRelPath = path
      .relative(syncFolderPath, conflictFullPath)
      .replace(/\\/g, '/');
    return conflictRelPath;
  }

  /** Duyệt đệ quy thư mục để thu thập đường dẫn tương đối chuẩn hóa `/` của mọi file hợp lệ */
  private async walkDirectory(rootDir: string, currentDir: string): Promise<string[]> {
    const results: string[] = [];
    const entries = await fs.readdir(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');

      if (this.shouldIgnoreRelativePath(relPath)) {
        continue;
      }

      if (entry.isDirectory()) {
        const subResults = await this.walkDirectory(rootDir, fullPath);
        results.push(...subResults);
      } else if (entry.isFile()) {
        results.push(relPath);
      }
    }

    return results;
  }

  private async fileExists(targetPath: string): Promise<boolean> {
    try {
      await fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  }
}
