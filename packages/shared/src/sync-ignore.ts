/**
 * Quy tắc bỏ qua (ignore) các file/thư mục tạm, metadata hệ điều hành và thành phần nội bộ
 * để tránh vòng lặp đồng bộ (sync loop) hoặc đẩy rác lên Cloud.
 */
import { LIST_FILE_NAME } from './list-file-codec.js';

/** Tên thư mục tạm dùng khi ghi file nguyên tử hoặc giải quyết xung đột */
export const SYNC_TMP_DIR_NAME = '.sync_tmp';
/** Tên thư mục thùng rác an toàn cục bộ lưu bản dự phòng file bị xóa từ xa */
export const SYNC_TRASH_DIR_NAME = '.sync_trash';
/** Tên thư mục sao lưu cục bộ các file chưa đồng bộ khi cô lập dữ liệu */
export const UNSYNCED_BACKUP_DIR_NAME = '.unsynced_local_backup';
/** Tên thư mục Git nội bộ (không đồng bộ để tránh hỏng repo hoặc tốn dung lượng) */
export const GIT_DIR_NAME = '.git';

/** Danh sách thư mục nội bộ do FolderSync tự tạo, luôn phải bỏ qua khi quét */
export const INTERNAL_SYNC_ARTIFACT_NAMES = [
  SYNC_TMP_DIR_NAME,
  SYNC_TRASH_DIR_NAME,
  UNSYNCED_BACKUP_DIR_NAME,
] as const;

/** Danh sách file/thư mục hệ thống đặc thù của OS/VCS không cần đồng bộ liên thiết bị */
export const SYSTEM_IGNORED_NAMES = [
  GIT_DIR_NAME,
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
] as const;

/** Tiền tố của các file khóa/tạm do trình soạn thảo (Office, LibreOffice, Emacs...) sinh ra */
export const TRANSIENT_FILE_PREFIXES = [
  SYNC_TMP_DIR_NAME,
  SYNC_TRASH_DIR_NAME,
  UNSYNCED_BACKUP_DIR_NAME,
  '.~lock.',
  '~$',
  '.#',
] as const;

/** Hậu tố của các file đang tải dở hoặc file tạm trình soạn thảo (Vim, trình duyệt...) */
export const TRANSIENT_FILE_SUFFIXES = [
  SYNC_TMP_DIR_NAME,
  '.swp',
  '.swx',
  '~',
  '.tmp',
  '.part',
  '.crdownload',
] as const;

const SYSTEM_IGNORED_SET = new Set<string>(SYSTEM_IGNORED_NAMES);
const INTERNAL_ARTIFACT_SET = new Set<string>(INTERNAL_SYNC_ARTIFACT_NAMES);

/** Kiểm tra tên file/thư mục có phải thành phần tạm nội bộ của FolderSync hay không. */
export function isInternalSyncArtifactName(name: string): boolean {
  return INTERNAL_ARTIFACT_SET.has(name);
}

/** Kiểm tra một tên file/thư mục đơn lẻ có cần bỏ qua khi quét đồng bộ hay không. */
export function shouldIgnoreSyncEntryName(
  name: string,
  options?: { ignoreListFile?: boolean },
): boolean {
  if (!name) return true;
  if (options?.ignoreListFile && name === LIST_FILE_NAME) return true;
  if (INTERNAL_ARTIFACT_SET.has(name) || SYSTEM_IGNORED_SET.has(name)) return true;

  return (
    TRANSIENT_FILE_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    TRANSIENT_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix))
  );
}

/** Kiểm tra một đường dẫn tương đối đầy đủ (kể cả thư mục cha) có cần bỏ qua hay không. */
export function shouldIgnoreSyncRelativePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return true;

  const segments = normalized.split('/');
  for (const seg of segments.slice(0, -1)) {
    if (isInternalSyncArtifactName(seg) || seg === GIT_DIR_NAME) {
      return true;
    }
  }

  const base = segments[segments.length - 1];
  return shouldIgnoreSyncEntryName(base, { ignoreListFile: true });
}
