/**
 * Adapter hệ thống tệp đa nền tảng cho FolderSync Mobile:
 * - Trên Android thật: sử dụng Expo FileSystem + Storage Access Framework (SAF) để đọc/ghi thư mục người dùng cấp quyền.
 * - Trên Web Simulator (`Platform.OS === 'web'`): chuyển hướng qua API `/__mobile_dev_fs/*` của Vite dev server
 *   để thao tác trực tiếp trên thư mục Linux giả lập.
 */
import { Linking, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import * as IntentLauncher from 'expo-intent-launcher';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import {
  LIST_FILE_NAME,
  resolveUniqueUploadPath,
  shouldIgnoreSyncEntryName,
  type LanPeerInfo,
  type ReachableLanPeer,
} from '@foldersync/shared';

const { StorageAccessFramework } = FileSystem;

const WEB_CONFIG_STORAGE_KEY = 'foldersync_mobile_config_v1';
const DEV_FS_PREFIX = 'devfs://';

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(256);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}

/** Kiểm tra xem app có đang chạy trong Android Dev Simulator trên trình duyệt hay không. */
export function isWebSimulator(): boolean {
  return Platform.OS === 'web';
}

/** Trả về URL mặc định của PC Desktop Bridge tùy theo môi trường (localhost trên web-sim, IP LAN trên máy thật). */
export function getDefaultDesktopBridgeUrl(): string {
  return isWebSimulator() ? 'http://localhost:8384' : 'http://10.10.10.66:8384';
}

/** Trả về tên thiết bị mặc định phân biệt giữa trình giả lập và điện thoại thật. */
export function getDefaultMobileDeviceName(): string {
  return isWebSimulator() ? 'Android-Sim' : 'Android-Phone';
}

/** Nhả luồng JS ngắn (`setTimeout 0`) để giao diện không bị đơ khi xử lý nhiều file liên tiếp. */
export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Tính chính xác số byte gốc từ chuỗi Base64 trong O(1) mà không cần decode sang Uint8Array. */
export function getBase64ByteLength(base64: string): number {
  const clean = /\s/.test(base64) ? base64.replace(/[\r\n\s]/g, '') : base64;
  if (!clean) return 0;
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** Giải mã chuỗi Base64 sang `Uint8Array` thuần JS (không phụ thuộc `Buffer` của Node). */
export function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const clean = base64.replace(/[\r\n\s]/g, '');
  if (!clean) {
    return new Uint8Array(new ArrayBuffer(0));
  }
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;

  const byteLength = Math.floor((clean.length * 3) / 4) - padding;
  const buffer = new ArrayBuffer(Math.max(0, byteLength));
  const bytes = new Uint8Array(buffer);

  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const encoded1 = B64_LOOKUP[clean.charCodeAt(i)];
    const encoded2 = B64_LOOKUP[clean.charCodeAt(i + 1)];
    const encoded3 = B64_LOOKUP[clean.charCodeAt(i + 2)];
    const encoded4 = B64_LOOKUP[clean.charCodeAt(i + 3)];

    if (p < byteLength) bytes[p++] = (encoded1 << 2) | (encoded2 >> 4);
    if (p < byteLength) bytes[p++] = ((encoded2 & 15) << 4) | (encoded3 >> 2);
    if (p < byteLength) bytes[p++] = ((encoded3 & 3) << 6) | (encoded4 & 63);
  }
  return bytes;
}

/** Mã hóa mảng byte `Uint8Array` sang chuỗi Base64 để ghi qua SAF hoặc gửi API JSON. */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let result = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b1 = bytes[i];
    const b2 = i + 1 < len ? bytes[i + 1] : 0;
    const b3 = i + 2 < len ? bytes[i + 2] : 0;

    result += B64_CHARS[b1 >> 2];
    result += B64_CHARS[((b1 & 3) << 4) | (b2 >> 4)];
    result += i + 1 < len ? B64_CHARS[((b2 & 15) << 2) | (b3 >> 6)] : '=';
    result += i + 2 < len ? B64_CHARS[b3 & 63] : '=';
  }
  return result;
}

function arrayBufferToHex(buffer: ArrayBuffer): string {
  const view = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/** Tính mã băm SHA-256 dạng hex từ dữ liệu Base64, dùng Web Crypto trên web-sim và `expo-crypto` trên Android native. */
export async function computeSha256HexFromBase64(base64Content: string): Promise<string> {
  const bytes = base64ToUint8Array(base64Content);
  if (isWebSimulator() && globalThis.crypto?.subtle) {
    const digestBuf = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return arrayBufferToHex(digestBuf);
  }
  const digestBuf = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes);
  return arrayBufferToHex(digestBuf);
}

/** Kiểm tra tên file/thư mục có thuộc danh sách bỏ qua đồng bộ (nhưng vẫn giữ `list-file.md` để đọc chỉ mục). */
export function shouldIgnoreSyncFileName(name: string): boolean {
  return shouldIgnoreSyncEntryName(name, { ignoreListFile: false });
}

const NATIVE_CONFIG_FILE_URI = `${
  FileSystem.documentDirectory ?? 'file:///data/local/tmp/'
}foldersync-mobile-config.json`;

/** Đọc chuỗi JSON cấu hình thô từ `localStorage` (web-sim) hoặc file nội bộ của app (native). */
export async function readRawMobileConfigJson(): Promise<string | null> {
  if (isWebSimulator()) {
    try {
      return globalThis.localStorage?.getItem(WEB_CONFIG_STORAGE_KEY) ?? null;
    } catch {
      return null;
    }
  }
  const info = await FileSystem.getInfoAsync(NATIVE_CONFIG_FILE_URI);
  if (!info.exists) {
    return null;
  }
  return FileSystem.readAsStringAsync(NATIVE_CONFIG_FILE_URI);
}

/** Ghi chuỗi JSON cấu hình thô xuống `localStorage` (web-sim) hoặc file nội bộ của app (native). */
export async function writeRawMobileConfigJson(json: string): Promise<void> {
  if (isWebSimulator()) {
    globalThis.localStorage?.setItem(WEB_CONFIG_STORAGE_KEY, json);
    return;
  }
  await FileSystem.writeAsStringAsync(NATIVE_CONFIG_FILE_URI, json);
}

function extractLinuxPathFromDevUri(uri: string): string {
  return uri.startsWith(DEV_FS_PREFIX) ? uri.slice(DEV_FS_PREFIX.length) : uri;
}

function extractFileNameFromSafUri(uri: string): string {
  const decoded = decodeURIComponent(uri);
  const parts = decoded.split(/[/:]/);
  return parts[parts.length - 1] || 'unknown';
}

/** Mở hộp thoại chọn thư mục đồng bộ (modal Linux trên web-sim hoặc Android SAF picker trên thiết bị thật). */
export async function requestSyncDirectoryUri(suggestedLabel?: string): Promise<string | null> {
  if (isWebSimulator()) {
    const customPicker = (
      globalThis as unknown as {
        __pickMobileSimFolder?: (label?: string) => Promise<string | null>;
      }
    ).__pickMobileSimFolder;

    let chosenPath: string | null = null;
    if (customPicker) {
      chosenPath = await customPicker(suggestedLabel);
    } else if (typeof globalThis.prompt === 'function') {
      const suffix = suggestedLabel
        ? `-${suggestedLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`
        : '';
      chosenPath = globalThis.prompt(
        'Nhập đường dẫn thư mục trên máy Dev để giả lập bộ nhớ Điện thoại Android:',
        `/tmp/foldersync-android-sim${suffix}`,
      );
    }

    if (!chosenPath || !chosenPath.trim()) {
      return null;
    }

    const res = await fetch('/__mobile_dev_fs/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: chosenPath.trim() }),
    });
    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errData.error || `Không thể tạo thư mục giả lập: ${chosenPath}`);
    }
    const data = (await res.json()) as { dir: string };
    return `${DEV_FS_PREFIX}${data.dir}`;
  }

  const perm = await StorageAccessFramework.requestDirectoryPermissionsAsync();
  if (!perm.granted) {
    return null;
  }
  return perm.directoryUri;
}

/** Sao chép các file cấp 1 từ thư mục cũ sang thư mục mới khi người dùng chọn chế độ `COPY_EXISTING`. */
export async function copyDirectoryFilesFlat(
  fromDirUri: string,
  toDirUri: string,
): Promise<number> {
  if (isWebSimulator()) {
    const res = await fetch('/__mobile_dev_fs/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fromDir: extractLinuxPathFromDevUri(fromDirUri),
        toDir: extractLinuxPathFromDevUri(toDirUri),
      }),
    });
    if (!res.ok) return 0;
    const data = (await res.json()) as { copiedCount?: number };
    return data.copiedCount ?? 0;
  }

  let copiedCount = 0;
  const childUris = await StorageAccessFramework.readDirectoryAsync(fromDirUri);
  for (const fileUri of childUris) {
    const name = extractFileNameFromSafUri(fileUri);
    if (shouldIgnoreSyncFileName(name)) continue;
    try {
      const base64Data = await FileSystem.readAsStringAsync(fileUri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      const destUri = await StorageAccessFramework.createFileAsync(
        toDirUri,
        name,
        'application/octet-stream',
      );
      await FileSystem.writeAsStringAsync(destUri, base64Data, {
        encoding: FileSystem.EncodingType.Base64,
      });
      copiedCount += 1;
    } catch {
      // Skip subdirectories or unreadable entries in flat SAF copy
    }
  }
  return copiedCount;
}

/**
 * Quét đệ quy toàn bộ cây thư mục SAF trên Android thật, đồng thời đọc trước nội dung Base64 của từng file.
 * Dùng cho chu kỳ đồng bộ đầy đủ (khi cần tính SHA-256 và phát hiện xóa/sửa cục bộ).
 */
async function scanNativeSafRecursive(
  dirUri: string,
  prefix: string,
  uriMap: Map<string, string>,
  fileContentsB64: Map<string, string>,
): Promise<void> {
  let childUris: string[] = [];
  try {
    childUris = await StorageAccessFramework.readDirectoryAsync(dirUri);
  } catch {
    return;
  }

  for (const uri of childUris) {
    const name = extractFileNameFromSafUri(uri);
    if (shouldIgnoreSyncFileName(name)) {
      continue;
    }

    const relPath = prefix ? `${prefix}/${name}` : name;
    if (relPath === LIST_FILE_NAME) {
      uriMap.set(relPath, uri);
      continue;
    }

    // Thử đọc như thư mục trước bằng `readDirectoryAsync`: nếu thành công thì đệ quy để giữ nguyên cấu trúc thư mục con
    // Prefer directory detection first to preserve folder structure correctly.
    try {
      await StorageAccessFramework.readDirectoryAsync(uri);
      await scanNativeSafRecursive(uri, relPath, uriMap, fileContentsB64);
      continue;
    } catch {
      // Not a directory, try as file below.
    }

    try {
      const b64 = await FileSystem.readAsStringAsync(uri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      uriMap.set(relPath, uri);
      fileContentsB64.set(relPath, b64);
    } catch {
      // Unreadable entry; skip.
    }
  }
}

/**
 * Tìm thư mục con `dirName` trong `parentDirUri` hoặc tạo mới nếu chưa tồn tại,
 * đảm bảo không tạo thư mục trùng tên trên SAF khi ghi file ở đường dẫn con.
 */
async function ensureNativeSafSubdirectory(
  parentDirUri: string,
  dirName: string,
): Promise<string> {
  const children = await StorageAccessFramework.readDirectoryAsync(parentDirUri);
  for (const childUri of children) {
    const childName = extractFileNameFromSafUri(childUri);
    if (childName === dirName) {
      try {
        await StorageAccessFramework.readDirectoryAsync(childUri);
        return childUri;
      } catch {
        // Name collision with file; fall through to create a uniquely named dir? unlikely.
      }
    }
  }
  return StorageAccessFramework.makeDirectoryAsync(parentDirUri, dirName);
}

/** Lỗi ném ra khi thư mục đồng bộ đã bị xóa hoặc mất quyền SAF (kích hoạt Safety Guard thay vì đồng bộ xóa hàng loạt). */
export class MissingLocalFolderError extends Error {
  public readonly code = 'MISSING_LOCAL_FOLDER';

  constructor(directoryUri: string) {
    super(`Thư mục đồng bộ không còn tồn tại hoặc mất quyền truy cập: ${directoryUri}`);
    this.name = 'MissingLocalFolderError';
  }
}

/** Tạo lại thư mục bị thiếu (chỉ khả dụng trên Web Simulator; Android SAF yêu cầu người dùng chọn lại quyền). */
export async function recreatePlatformDirectory(directoryUri: string): Promise<boolean> {
  if (isWebSimulator()) {
    const dir = extractLinuxPathFromDevUri(directoryUri);
    const res = await fetch('/__mobile_dev_fs/mkdir', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir }),
    });
    if (!res.ok) {
      throw new Error(`Không thể tạo lại thư mục giả lập "${dir}".`);
    }
    return true;
  }
  return false;
}

/**
 * Quét đầy đủ thư mục đồng bộ (trả về `uriMap`, nội dung Base64 của mọi file và `list-file.md`).
 * Nếu `requireExisting: true` mà thư mục không tồn tại/mất quyền SAF, ném `MissingLocalFolderError`.
 */
export async function scanPlatformDirectory(
  directoryUri: string,
  options?: { requireExisting?: boolean },
): Promise<{
  uriMap: Map<string, string>;
  fileContentsB64: Map<string, string>;
  listFileMarkdown: string | null;
}> {
  const uriMap = new Map<string, string>();
  const fileContentsB64 = new Map<string, string>();

  if (isWebSimulator()) {
    const dir = extractLinuxPathFromDevUri(directoryUri);
    const createFlag = options?.requireExisting ? 'false' : 'true';
    const res = await fetch(
      `/__mobile_dev_fs/scan?dir=${encodeURIComponent(dir)}&createIfMissing=${createFlag}`,
    );
    if (res.status === 404) {
      throw new MissingLocalFolderError(directoryUri);
    }
    if (!res.ok) {
      return { uriMap, fileContentsB64, listFileMarkdown: null };
    }
    const data = (await res.json()) as {
      files: Array<{ relPath: string; b64: string }>;
      listFileMarkdown: string | null;
    };
    for (const item of data.files) {
      uriMap.set(item.relPath, `${DEV_FS_PREFIX}${dir}/${item.relPath}`);
      fileContentsB64.set(item.relPath, item.b64);
    }
    if (data.listFileMarkdown !== null) {
      uriMap.set(LIST_FILE_NAME, `${DEV_FS_PREFIX}${dir}/${LIST_FILE_NAME}`);
    }
    return {
      uriMap,
      fileContentsB64,
      listFileMarkdown: data.listFileMarkdown,
    };
  }

  try {
    await StorageAccessFramework.readDirectoryAsync(directoryUri);
  } catch {
    if (options?.requireExisting) {
      throw new MissingLocalFolderError(directoryUri);
    }
    return { uriMap, fileContentsB64, listFileMarkdown: null };
  }

  await scanNativeSafRecursive(directoryUri, '', uriMap, fileContentsB64);
  let listFileMarkdown: string | null = null;
  const listFileUri = uriMap.get(LIST_FILE_NAME);
  if (listFileUri) {
    try {
      listFileMarkdown = await FileSystem.readAsStringAsync(listFileUri, {
        encoding: FileSystem.EncodingType.UTF8,
      });
    } catch {
      listFileMarkdown = null;
    }
  }

  return { uriMap, fileContentsB64, listFileMarkdown };
}

export interface PlatformFastFileMeta {
  relPath: string;
  size?: number;
  modifiedAt?: string;
}

/**
 * Quét đệ quy chỉ thu thập danh sách `relPath` và `uriMap` trên SAF,
 * bỏ qua bước đọc Base64 từng file để tránh nghẽn JS thread khi chuyển vùng hoặc mở danh sách file.
 */
async function scanNativeSafMetadataRecursive(
  dirUri: string,
  prefix: string,
  uriMap: Map<string, string>,
  fileMetaList: PlatformFastFileMeta[],
  includeStat = false,
): Promise<void> {
  let childUris: string[] = [];
  try {
    childUris = await StorageAccessFramework.readDirectoryAsync(dirUri);
  } catch {
    return;
  }

  let processedCount = 0;
  for (const uri of childUris) {
    const name = extractFileNameFromSafUri(uri);
    if (shouldIgnoreSyncFileName(name)) {
      continue;
    }

    const relPath = prefix ? `${prefix}/${name}` : name;
    if (relPath === LIST_FILE_NAME) {
      uriMap.set(relPath, uri);
      continue;
    }

    try {
      await StorageAccessFramework.readDirectoryAsync(uri);
      await scanNativeSafMetadataRecursive(uri, relPath, uriMap, fileMetaList, includeStat);
      continue;
    } catch {
      // Not a directory -> record URI only without reading Base64 or hashing
    }

    uriMap.set(relPath, uri);
    let size: number | undefined;
    let modifiedAt: string | undefined;
    if (includeStat) {
      try {
        const info = await FileSystem.getInfoAsync(uri);
        if (info.exists) {
          if ('size' in info && typeof info.size === 'number') {
            size = info.size;
          }
          if ('modificationTime' in info && typeof info.modificationTime === 'number') {
            const rawMs =
              info.modificationTime < 1e12 ? info.modificationTime * 1000 : info.modificationTime;
            modifiedAt = new Date(rawMs).toISOString();
          }
        }
      } catch {
        // Bỏ qua lỗi đọc stat trên một số SAF provider
      }
      processedCount += 1;
      if (processedCount % 4 === 0) {
        await yieldToUi();
      }
    }
    fileMetaList.push({ relPath, size, modifiedAt });
  }
}

/**
 * Quét nhanh chỉ mục & URI để hiển thị UI / chuyển vùng tức thì,
 * KHÔNG đọc nội dung Base64 và KHÔNG băm SHA-256 trên JS thread.
 */
export async function scanPlatformDirectoryFast(
  directoryUri: string,
  options?: { requireExisting?: boolean; includeStat?: boolean },
): Promise<{
  uriMap: Map<string, string>;
  fileMetaList: PlatformFastFileMeta[];
  listFileMarkdown: string | null;
}> {
  const uriMap = new Map<string, string>();
  const fileMetaList: PlatformFastFileMeta[] = [];

  if (isWebSimulator()) {
    const dir = extractLinuxPathFromDevUri(directoryUri);
    const createFlag = options?.requireExisting ? 'false' : 'true';
    const res = await fetch(
      `/__mobile_dev_fs/list?dir=${encodeURIComponent(dir)}&createIfMissing=${createFlag}`,
    );
    if (res.status === 404) {
      throw new MissingLocalFolderError(directoryUri);
    }
    if (!res.ok) {
      return { uriMap, fileMetaList, listFileMarkdown: null };
    }
    const data = (await res.json()) as {
      files: Array<{ relPath: string; size?: number; modifiedAt?: string }>;
      listFileMarkdown: string | null;
    };
    for (const item of data.files) {
      uriMap.set(item.relPath, `${DEV_FS_PREFIX}${dir}/${item.relPath}`);
      fileMetaList.push(item);
    }
    if (data.listFileMarkdown !== null) {
      uriMap.set(LIST_FILE_NAME, `${DEV_FS_PREFIX}${dir}/${LIST_FILE_NAME}`);
    }
    return { uriMap, fileMetaList, listFileMarkdown: data.listFileMarkdown };
  }

  try {
    await StorageAccessFramework.readDirectoryAsync(directoryUri);
  } catch {
    if (options?.requireExisting) {
      throw new MissingLocalFolderError(directoryUri);
    }
    return { uriMap, fileMetaList, listFileMarkdown: null };
  }

  await scanNativeSafMetadataRecursive(
    directoryUri,
    '',
    uriMap,
    fileMetaList,
    Boolean(options?.includeStat),
  );
  let listFileMarkdown: string | null = null;
  const listFileUri = uriMap.get(LIST_FILE_NAME);
  if (listFileUri) {
    try {
      listFileMarkdown = await FileSystem.readAsStringAsync(listFileUri, {
        encoding: FileSystem.EncodingType.UTF8,
      });
    } catch {
      listFileMarkdown = null;
    }
  }

  return { uriMap, fileMetaList, listFileMarkdown };
}

/**
 * Ghi file (text UTF-8 hoặc binary Base64) vào thư mục đồng bộ, tự tạo thư mục con nếu cần.
 * Trên Android SAF luôn tìm URI sẵn có trước khi gọi `createFileAsync` để tránh sinh file trùng tên kiểu `file (1).jpg`.
 */
export async function writePlatformFile(
  directoryUri: string,
  uriMap: Map<string, string>,
  relativePath: string,
  content: string,
  isBase64: boolean,
): Promise<string> {
  const normalizedRelPath = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');

  if (isWebSimulator()) {
    const dir = extractLinuxPathFromDevUri(directoryUri);
    const res = await fetch('/__mobile_dev_fs/write', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dir,
        relPath: normalizedRelPath,
        content,
        isBase64,
      }),
    });
    if (!res.ok) {
      throw new Error(`Không thể ghi file giả lập "${normalizedRelPath}".`);
    }
    const uri = `${DEV_FS_PREFIX}${dir}/${normalizedRelPath}`;
    uriMap.set(normalizedRelPath, uri);
    return uri;
  }

  let existingUri = uriMap.get(normalizedRelPath);
  if (!existingUri) {
    // Try to resolve parent path and find an existing child with the same name
    // to avoid creating duplicate files (e.g. "file (1).jpg") on SAF providers.
    try {
      let parentUri = directoryUri;
      const parts = normalizedRelPath.split('/').filter(Boolean);
      const fileName = parts.pop() || normalizedRelPath;
      if (normalizedRelPath !== LIST_FILE_NAME) {
        for (const dirName of parts) {
          parentUri = await ensureNativeSafSubdirectory(parentUri, dirName);
        }
      }
      const safKey = normalizedRelPath === LIST_FILE_NAME ? LIST_FILE_NAME : fileName;
      const children = await StorageAccessFramework.readDirectoryAsync(parentUri);
      for (const childUri of children) {
        if (extractFileNameFromSafUri(childUri) === safKey) {
          existingUri = childUri;
          uriMap.set(normalizedRelPath, childUri);
          break;
        }
      }
    } catch {
      // Fall through to create path below.
    }
  }

  if (existingUri) {
    await FileSystem.writeAsStringAsync(existingUri, content, {
      encoding: isBase64 ? FileSystem.EncodingType.Base64 : FileSystem.EncodingType.UTF8,
    });
    return existingUri;
  }

  let parentUri = directoryUri;
  const parts = normalizedRelPath.split('/').filter(Boolean);
  const fileName = parts.pop() || normalizedRelPath;
  if (normalizedRelPath !== LIST_FILE_NAME) {
    for (const dirName of parts) {
      parentUri = await ensureNativeSafSubdirectory(parentUri, dirName);
    }
  }

  const safKey = normalizedRelPath === LIST_FILE_NAME ? LIST_FILE_NAME : fileName;
  const fileUri = await StorageAccessFramework.createFileAsync(
    parentUri,
    safKey,
    'application/octet-stream',
  );
  uriMap.set(normalizedRelPath, fileUri);
  await FileSystem.writeAsStringAsync(fileUri, content, {
    encoding: isBase64 ? FileSystem.EncodingType.Base64 : FileSystem.EncodingType.UTF8,
  });
  return fileUri;
}

/** Lỗi ném ra khi người dùng mở một file có trong `list-file.md` nhưng chưa tải về máy cục bộ. */
export class FileNotLocalYetError extends Error {
  public readonly code = 'FILE_NOT_LOCAL_YET';

  constructor(relativePath: string) {
    super(
      `File "${relativePath}" chưa tải về điện thoại (đang chờ máy khác đồng bộ). Hãy đợi đồng bộ xong hoặc bấm Đồng bộ ngay!`,
    );
    this.name = 'FileNotLocalYetError';
  }
}

/**
 * Tìm lại URI của một file theo `relativePath` nếu `uriMap` cục bộ chưa có (ví dụ vừa tải hoặc vừa đổi vùng).
 */
export async function resolvePlatformFileUri(
  directoryUri: string,
  uriMap: Map<string, string>,
  relativePath: string,
): Promise<string | null> {
  const normalizedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const cached = uriMap.get(normalizedRel);
  if (cached) {
    return cached;
  }

  if (isWebSimulator()) {
    const dir = extractLinuxPathFromDevUri(directoryUri);
    try {
      const res = await fetch(
        `/__mobile_dev_fs/list?dir=${encodeURIComponent(dir)}&createIfMissing=false`,
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { files?: Array<{ relPath: string }> };
      const hit = (data.files ?? []).find((f) => f.relPath === normalizedRel);
      if (!hit) return null;
      const uri = `${DEV_FS_PREFIX}${dir}/${normalizedRel}`;
      uriMap.set(normalizedRel, uri);
      return uri;
    } catch {
      return null;
    }
  }

  if (!directoryUri) return null;
  try {
    let currentDirUri = directoryUri;
    const segments = normalizedRel.split('/').filter(Boolean);
    if (segments.length === 0) return null;

    for (let i = 0; i < segments.length; i++) {
      const targetName = segments[i];
      const children = await StorageAccessFramework.readDirectoryAsync(currentDirUri);
      const matched = children.find((childUri) => extractFileNameFromSafUri(childUri) === targetName);
      if (!matched) return null;
      if (i === segments.length - 1) {
        uriMap.set(normalizedRel, matched);
        return matched;
      }
      currentDirUri = matched;
    }
    return null;
  } catch {
    return null;
  }
}

/** Đọc nội dung một file dưới dạng chuỗi Base64 từ dev-fs hoặc SAF URI (chặn URI rỗng). */
export async function readPlatformFileBase64(
  directoryUri: string,
  fileUri: string,
  relativePath: string,
): Promise<string> {
  if (isWebSimulator()) {
    const dir = extractLinuxPathFromDevUri(directoryUri);
    const res = await fetch(
      `/__mobile_dev_fs/read?dir=${encodeURIComponent(dir)}&relPath=${encodeURIComponent(
        relativePath,
      )}`,
    );
    if (res.status === 404) {
      throw new FileNotLocalYetError(relativePath);
    }
    if (!res.ok) {
      throw new Error(`Không thể đọc file giả lập "${relativePath}".`);
    }
    const data = (await res.json()) as { b64: string };
    return data.b64;
  }

  const effectiveUri =
    fileUri || (await resolvePlatformFileUri(directoryUri, new Map(), relativePath));
  if (!effectiveUri) {
    throw new FileNotLocalYetError(relativePath);
  }

  return FileSystem.readAsStringAsync(effectiveUri, {
    encoding: FileSystem.EncodingType.Base64,
  });
}

/** Xóa file cục bộ trên dev-fs hoặc qua `StorageAccessFramework.deleteAsync`. */
export async function deletePlatformFile(
  directoryUri: string,
  fileUri: string | undefined,
  relativePath: string,
): Promise<void> {
  if (isWebSimulator()) {
    const dir = extractLinuxPathFromDevUri(directoryUri);
    await fetch('/__mobile_dev_fs/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir, relPath: relativePath }),
    }).catch(() => undefined);
    return;
  }

  if (fileUri) {
    await StorageAccessFramework.deleteAsync(fileUri, { idempotent: true });
  }
}

/**
 * Tải file từ URL (Google Drive) về dạng Base64 kèm callback tiến độ theo byte:
 * - Trên Web Simulator: đọc stream qua `res.body.getReader()` để báo tiến độ real-time.
 * - Trên Android thật: dùng `FileSystem.createDownloadResumable` tải ra file cache tạm rồi đọc Base64 và xóa file tạm.
 */
export async function downloadUrlAsBase64(
  url: string,
  headers: Record<string, string>,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
  idleTimeoutMs = 15_000,
): Promise<string> {
  if (isWebSimulator()) {
    const controller = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), idleTimeoutMs);
    };
    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    resetIdle();
    let res: Response;
    try {
      res = await fetch(url, { headers, signal: controller.signal });
    } catch (err) {
      clearIdle();
      throw err;
    }
    if (!res.ok) {
      clearIdle();
      throw new Error(`Tải file thất bại (HTTP ${res.status}).`);
    }
    resetIdle();
    const headerLen = Number(res.headers.get('content-length') || 0);
    const totalBytes = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : 0;
    onProgress?.(0, totalBytes);

    try {
      if (res.body && onProgress) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let loaded = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          resetIdle();
          if (value && value.byteLength > 0) {
            chunks.push(value);
            loaded += value.byteLength;
            onProgress(loaded, totalBytes);
          }
        }
        const merged = new Uint8Array(loaded);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        onProgress(loaded, totalBytes > 0 ? totalBytes : loaded);
        return uint8ArrayToBase64(merged);
      }

      const buf = await res.arrayBuffer();
      resetIdle();
      const bytes = new Uint8Array(buf);
      onProgress?.(bytes.byteLength, totalBytes > 0 ? totalBytes : bytes.byteLength);
      return uint8ArrayToBase64(bytes);
    } finally {
      clearIdle();
    }
  }

  const tmpLocal = `${FileSystem.cacheDirectory ?? ''}dl_${Date.now()}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  onProgress?.(0, 0);
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let downloadResumable: ReturnType<typeof FileSystem.createDownloadResumable> | null = null;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      void downloadResumable?.cancelAsync().catch(() => undefined);
    }, idleTimeoutMs);
  };
  const clearIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  downloadResumable = FileSystem.createDownloadResumable(
    url,
    tmpLocal,
    { headers },
    (dp) => {
      resetIdle();
      const total = dp.totalBytesExpectedToWrite > 0 ? dp.totalBytesExpectedToWrite : 0;
      onProgress?.(dp.totalBytesWritten, total);
    },
  );
  resetIdle();
  let dlRes: Awaited<ReturnType<typeof downloadResumable.downloadAsync>> | undefined;
  try {
    dlRes = await downloadResumable.downloadAsync();
    if (timedOut) {
      throw new Error(`Tải file bị ngắt do hết thời gian chờ (${idleTimeoutMs}ms).`);
    }
    if (!dlRes || !dlRes.uri) {
      throw new Error('Không thể tải file.');
    }
    if (typeof dlRes.status === 'number' && dlRes.status >= 400) {
      throw new Error(`Tải file thất bại (HTTP ${dlRes.status}).`);
    }
    return await FileSystem.readAsStringAsync(dlRes.uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
  } finally {
    clearIdle();
    await FileSystem.deleteAsync(dlRes?.uri ?? tmpLocal, { idempotent: true });
  }
}

/** Trả về dung lượng bộ nhớ trống còn lại (byte) trên thiết bị, hoặc `null` nếu không đọc được. */
export async function getPlatformFreeDiskBytes(directoryUri: string): Promise<number | null> {
  if (isWebSimulator()) {
    try {
      const dir = extractLinuxPathFromDevUri(directoryUri);
      const res = await fetch(
        `/__mobile_dev_fs/free-space?dir=${encodeURIComponent(dir || '')}`,
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { freeBytes?: number | null };
      return typeof data.freeBytes === 'number' && Number.isFinite(data.freeBytes)
        ? data.freeBytes
        : null;
    } catch {
      return null;
    }
  }

  try {
    const free = await FileSystem.getFreeDiskStorageAsync();
    return typeof free === 'number' && Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

const LAN_AUTH_HEADER = 'x-foldersync-lan-token';

/**
 * Dò song song các thiết bị cùng mạng LAN (từ `zones-registry.json` và `desktopBridgeUrl` dự phòng)
 * qua endpoint `/api/lan/ping` với timeout ngắn (~700ms).
 */
export async function probeMobileLanPeers(params: {
  selfDeviceName: string;
  peers: LanPeerInfo[];
  desktopBridgeUrl?: string;
  lanAuthSecret: string | null;
  timeoutMs?: number;
}): Promise<ReachableLanPeer[]> {
  const { selfDeviceName, peers, desktopBridgeUrl, lanAuthSecret, timeoutMs = 700 } = params;
  if (!lanAuthSecret) {
    return [];
  }

  const candidateEndpoints = new Map<string, string[]>();
  for (const peer of peers) {
    if (!peer.deviceName || peer.deviceName === selfDeviceName) continue;
    for (const rawEp of peer.endpoints) {
      const ep = rawEp.trim().replace(/\/+$/, '');
      if (!ep) continue;
      if (!candidateEndpoints.has(ep)) {
        candidateEndpoints.set(ep, peer.zoneIds);
      }
    }
  }

  const bridgeEp = desktopBridgeUrl?.trim().replace(/\/+$/, '');
  if (bridgeEp && !candidateEndpoints.has(bridgeEp)) {
    candidateEndpoints.set(bridgeEp, []);
  }

  if (candidateEndpoints.size === 0) {
    return [];
  }

  const checks = [...candidateEndpoints.entries()].map(
    async ([endpoint, fallbackZones]): Promise<ReachableLanPeer | null> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const startedAt = Date.now();
      try {
        const res = await fetch(`${endpoint}/api/lan/ping`, {
          method: 'GET',
          headers: { [LAN_AUTH_HEADER]: lanAuthSecret },
          signal: controller.signal,
        });
        if (!res.ok) return null;
        const data = (await res.json()) as {
          ok?: boolean;
          deviceName?: string;
          zoneIds?: string[];
        };
        if (!data.ok || !data.deviceName || data.deviceName === selfDeviceName) {
          return null;
        }
        return {
          deviceName: data.deviceName,
          endpoint,
          latencyMs: Math.max(1, Date.now() - startedAt),
          zoneIds: Array.isArray(data.zoneIds) ? data.zoneIds.map(String) : fallbackZones,
        };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  );

  const settled = await Promise.all(checks);
  const bestByDevice = new Map<string, ReachableLanPeer>();
  for (const item of settled) {
    if (!item) continue;
    const prev = bestByDevice.get(item.deviceName);
    if (!prev || item.latencyMs < prev.latencyMs) {
      bestByDevice.set(item.deviceName, item);
    }
  }

  return [...bestByDevice.values()].sort((a, b) => a.latencyMs - b.latencyMs);
}

/** Tải trực tiếp một file từ máy cùng mạng LAN về dạng Base64 kèm tiến độ theo byte. */
export async function downloadFromLanPeerAsBase64(params: {
  endpoint: string;
  lanAuthSecret: string;
  zoneId: string;
  relativePath: string;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
}): Promise<string> {
  const base = params.endpoint.replace(/\/+$/, '');
  const url = `${base}/api/lan/file?zoneId=${encodeURIComponent(
    params.zoneId,
  )}&path=${encodeURIComponent(params.relativePath)}`;
  return downloadUrlAsBase64(url, { [LAN_AUTH_HEADER]: params.lanAuthSecret }, params.onProgress);
}

/**
 * Đẩy trực tiếp một file từ điện thoại sang máy cùng mạng LAN qua HTTP POST:
 * - Trên Android thật: stream native qua `FileSystem.createUploadTask` (`BINARY_CONTENT`) không nghẽn JS thread.
 * - Trên Web Simulator: dùng `predecodedBytes` + XHR có idle timeout chống treo.
 * - Trả về `{ ok: false, conflict: true }` khi máy nhận báo `409` để engine đẩy qua Cloud xử lý xung đột.
 */
export async function uploadBase64ToLanPeer(params: {
  endpoint: string;
  lanAuthSecret: string;
  zoneId: string;
  relativePath: string;
  fileUri?: string;
  base64Content?: string;
  predecodedBytes?: Uint8Array<ArrayBuffer>;
  sha256: string;
  baseSha256?: string;
  modifiedAt: string;
  updatedBy: string;
  expectedFileBytes?: number;
  idleTimeoutMs?: number;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
}): Promise<{ ok: boolean; conflict?: boolean; diskFull?: boolean }> {
  const idleTimeoutMs = params.idleTimeoutMs ?? 15_000;
  const base = params.endpoint.replace(/\/+$/, '');
  const baseParam = params.baseSha256 ? `&baseSha256=${encodeURIComponent(params.baseSha256)}` : '';
  const url = `${base}/api/lan/file?zoneId=${encodeURIComponent(
    params.zoneId,
  )}&path=${encodeURIComponent(params.relativePath)}&sha256=${encodeURIComponent(
    params.sha256,
  )}${baseParam}&modifiedAt=${encodeURIComponent(params.modifiedAt)}&updatedBy=${encodeURIComponent(
    params.updatedBy,
  )}`;

  // Nhánh native Android: stream nhị phân trực tiếp qua FileSystem.createUploadTask (tránh decode Base64 trong JS)
  if (!isWebSimulator() && params.fileUri) {
    const targetTotal = params.expectedFileBytes ?? 0;
    params.onProgress?.(0, targetTotal);

    let localFileUri = params.fileUri;
    let tempCacheUri: string | null = null;
    if (!localFileUri.startsWith('file://')) {
      tempCacheUri = `${FileSystem.cacheDirectory ?? ''}lan_up_${Date.now()}_${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      await FileSystem.copyAsync({ from: params.fileUri, to: tempCacheUri });
      localFileUri = tempCacheUri;
    }

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    let task: ReturnType<typeof FileSystem.createUploadTask> | null = null;
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        void task?.cancelAsync().catch(() => undefined);
      }, idleTimeoutMs);
    };
    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    try {
      task = FileSystem.createUploadTask(
        url,
        localFileUri,
        {
          httpMethod: 'POST',
          uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
          headers: {
            [LAN_AUTH_HEADER]: params.lanAuthSecret,
            'Content-Type': 'application/octet-stream',
          },
        },
        (up) => {
          resetIdle();
          const denom = up.totalBytesExpectedToSend > 0 ? up.totalBytesExpectedToSend : targetTotal;
          params.onProgress?.(up.totalBytesSent, denom);
        },
      );
      resetIdle();
      const upRes = await task.uploadAsync();
      clearIdle();
      if (timedOut) {
        throw new Error(`Đẩy file qua LAN quá thời gian chờ (${idleTimeoutMs}ms).`);
      }
      if (!upRes) {
        throw new Error('Không nhận được phản hồi khi gửi file qua LAN.');
      }
      if (upRes.status === 409) {
        return { ok: false, conflict: true };
      }
      if (upRes.status === 507) {
        return { ok: false, diskFull: true };
      }
      if (upRes.status >= 200 && upRes.status < 300) {
        params.onProgress?.(targetTotal, targetTotal);
        return { ok: true };
      }
      throw new Error(`Đẩy file qua LAN thất bại (HTTP ${upRes.status}).`);
    } finally {
      clearIdle();
      if (tempCacheUri) {
        await FileSystem.deleteAsync(tempCacheUri, { idempotent: true }).catch(() => undefined);
      }
    }
  }

  let bytes = params.predecodedBytes;
  if (!bytes) {
    await yieldToUi();
    bytes = base64ToUint8Array(params.base64Content ?? '');
  }
  const targetTotal =
    params.expectedFileBytes && params.expectedFileBytes > 0
      ? params.expectedFileBytes
      : bytes.byteLength;

  if (typeof XMLHttpRequest !== 'undefined') {
    params.onProgress?.(0, targetTotal);
    return new Promise<{ ok: boolean; conflict?: boolean; diskFull?: boolean }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const clearIdle = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };
      const resetIdle = () => {
        clearIdle();
        idleTimer = setTimeout(() => {
          xhr.abort();
          reject(new Error(`Đẩy file qua LAN quá thời gian chờ (${idleTimeoutMs}ms).`));
        }, idleTimeoutMs);
      };

      xhr.open('POST', url, true);
      xhr.setRequestHeader(LAN_AUTH_HEADER, params.lanAuthSecret);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');

      xhr.upload.onprogress = (ev) => {
        resetIdle();
        const denom = ev.lengthComputable && ev.total > 0 ? ev.total : targetTotal;
        const ratio = denom > 0 ? Math.min(1, ev.loaded / denom) : 0;
        params.onProgress?.(Math.round(ratio * targetTotal), targetTotal);
      };

      xhr.onload = () => {
        clearIdle();
        if (xhr.status === 409) {
          resolve({ ok: false, conflict: true });
          return;
        }
        if (xhr.status === 507) {
          resolve({ ok: false, diskFull: true });
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          params.onProgress?.(targetTotal, targetTotal);
          resolve({ ok: true });
          return;
        }
        reject(new Error(`Đẩy file qua LAN thất bại (HTTP ${xhr.status}).`));
      };
      xhr.onerror = () => {
        clearIdle();
        reject(new Error('Lỗi kết nối LAN khi gửi file.'));
      };
      xhr.onabort = () => {
        clearIdle();
        reject(new Error('Đã hủy gửi file qua LAN.'));
      };
      resetIdle();
      xhr.send(bytes!.buffer);
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), idleTimeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        [LAN_AUTH_HEADER]: params.lanAuthSecret,
        'Content-Type': 'application/octet-stream',
      },
      body: bytes.buffer,
      signal: controller.signal,
    });
    if (res.status === 409) {
      return { ok: false, conflict: true };
    }
    if (res.status === 507) {
      return { ok: false, diskFull: true };
    }
    if (!res.ok) {
      throw new Error(`Đẩy file qua LAN thất bại (HTTP ${res.status}).`);
    }
    return { ok: true };
  } finally {
    clearTimeout(timer);
  }
}

/** Suy đoán MIME type từ phần mở rộng tên file để xem ảnh hoặc mở bằng app ngoài trên Android. */
export function getMimeTypeFromFileName(relativePath: string): string {
  const ext = relativePath.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'svg':
      return 'image/svg+xml';
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'mkv':
      return 'video/x-matroska';
    case 'webm':
      return 'video/webm';
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'pdf':
      return 'application/pdf';
    case 'md':
      return 'text/markdown';
    case 'json':
      return 'application/json';
    case 'txt':
    case 'log':
    case 'csv':
      return 'text/plain';
    default:
      return 'application/octet-stream';
  }
}

/** Đọc nội dung file văn bản UTF-8 để hiển thị trong trình xem/sửa in-app. */
export async function readPlatformFileText(
  directoryUri: string,
  fileUri: string,
  relativePath: string,
): Promise<string> {
  if (!isWebSimulator()) {
    const effectiveUri =
      fileUri || (await resolvePlatformFileUri(directoryUri, new Map(), relativePath));
    if (!effectiveUri) {
      throw new FileNotLocalYetError(relativePath);
    }
    return FileSystem.readAsStringAsync(effectiveUri, {
      encoding: FileSystem.EncodingType.UTF8,
    });
  }
  const b64 = await readPlatformFileBase64(directoryUri, fileUri, relativePath);
  const bytes = base64ToUint8Array(b64);
  return new TextDecoder('utf-8').decode(bytes);
}

/** Đổi tên hoặc di chuyển đường dẫn file bằng cách ghi sang đường dẫn mới rồi xóa bản cũ. */
export async function renamePlatformFile(
  directoryUri: string,
  uriMap: Map<string, string>,
  oldRelPath: string,
  newRelPath: string,
): Promise<string> {
  const oldUri = uriMap.get(oldRelPath) ?? '';
  const b64 = await readPlatformFileBase64(directoryUri, oldUri, oldRelPath);
  const newUri = await writePlatformFile(directoryUri, uriMap, newRelPath, b64, true);
  await deletePlatformFile(directoryUri, oldUri || undefined, oldRelPath);
  uriMap.delete(oldRelPath);
  return newUri;
}

/**
 * Mở file bằng ứng dụng ngoài:
 * - Web Simulator: tạo Blob URL và mở tab mới.
 * - Android thật: sao chép từ SAF sang cache nội bộ rồi lấy `content://` FileProvider URI kèm quyền đọc
 *   (`FLAG_GRANT_READ_URI_PERMISSION`) để các app xem ảnh/video/PDF không bị lỗi từ chối truy cập SAF.
 */
export async function openPlatformFileExternal(
  directoryUri: string,
  fileUri: string | undefined,
  relativePath: string,
): Promise<void> {
  const mimeType = getMimeTypeFromFileName(relativePath);
  if (isWebSimulator()) {
    const b64 = await readPlatformFileBase64(directoryUri, fileUri ?? '', relativePath);
    const bytes = base64ToUint8Array(b64);
    const blob = new Blob([bytes], { type: mimeType });
    const blobUrl = URL.createObjectURL(blob);
    window.open(blobUrl, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    return;
  }

  if (!fileUri) {
    throw new Error('Không tìm thấy URI của file trên thiết bị.');
  }

  // Copy SAF document to cache first so external players get a valid FileProvider URI
  // with FLAG_GRANT_READ_URI_PERMISSION and explicit MIME type.
  const rawBaseName = relativePath.split('/').pop() || 'file';
  const safeBaseName = rawBaseName.replace(/[^\p{L}\p{N}._-]/gu, '_');
  const cacheDir = `${FileSystem.cacheDirectory ?? ''}foldersync_open/`;
  await FileSystem.deleteAsync(cacheDir, { idempotent: true }).catch(() => undefined);
  await FileSystem.makeDirectoryAsync(cacheDir, { intermediates: true }).catch(() => undefined);
  const localCacheUri = `${cacheDir}${Date.now()}_${safeBaseName}`;

  try {
    await FileSystem.copyAsync({ from: fileUri, to: localCacheUri });
  } catch {
    const b64 = await FileSystem.readAsStringAsync(fileUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    await FileSystem.writeAsStringAsync(localCacheUri, b64, {
      encoding: FileSystem.EncodingType.Base64,
    });
  }

  const contentUri = await FileSystem.getContentUriAsync(localCacheUri);
  if (Platform.OS === 'android') {
    await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
      data: contentUri,
      flags: 1, // Intent.FLAG_GRANT_READ_URI_PERMISSION
      type: mimeType,
    });
    return;
  }

  await Linking.openURL(contentUri);
}

export type MessengerUploadKind = 'IMAGE' | 'VIDEO' | 'MEDIA' | 'DOCUMENT';

function inferExtensionFromMime(mimeType?: string | null, fallbackKind?: MessengerUploadKind): string {
  if (mimeType) {
    const sub = mimeType.split('/')[1]?.split(';')[0]?.toLowerCase();
    if (sub === 'jpeg') return 'jpg';
    if (sub === 'quicktime') return 'mov';
    if (sub === 'x-matroska') return 'mkv';
    if (sub && /^[a-z0-9]{2,6}$/.test(sub)) return sub;
  }
  if (fallbackKind === 'VIDEO') return 'mp4';
  if (fallbackKind === 'IMAGE') return 'jpg';
  return 'bin';
}

/**
 * Mở bộ chọn ảnh/video (`ImagePicker`) hoặc tài liệu (`DocumentPicker`) kiểu Messenger
 * rồi sao chép các tệp được chọn vào thư mục đồng bộ hiện tại (theo `targetSubDir`).
 */
export async function pickAndCopyFilesToSyncFolder(options: {
  directoryUri: string;
  uriMap: Map<string, string>;
  targetSubDir?: string;
  kind: MessengerUploadKind;
}): Promise<string[]> {
  const { directoryUri, uriMap, targetSubDir, kind } = options;

  interface PickedAsset {
    uri: string;
    name: string;
    mimeType?: string | null;
    fallbackKind: 'IMAGE' | 'VIDEO' | 'DOCUMENT';
  }
  const assets: PickedAsset[] = [];

  // Dùng DocumentPicker cho cả Ảnh/Video/Tài liệu để Android giữ nguyên 100% tên file gốc thật
  // thay vì bị Android Photo Picker ẩn tên gốc thành chuỗi số MediaStore (1000047145.jpg).
  const mimeFilter: string | string[] =
    kind === 'IMAGE'
      ? 'image/*'
      : kind === 'VIDEO'
        ? 'video/*'
        : kind === 'MEDIA'
          ? ['image/*', 'video/*']
          : '*/*';

  const docRes = await DocumentPicker.getDocumentAsync({
    type: mimeFilter,
    multiple: true,
    copyToCacheDirectory: false,
  });
  if (docRes.canceled || !docRes.assets || docRes.assets.length === 0) {
    return [];
  }
  for (const a of docRes.assets) {
    const inferredKind: 'IMAGE' | 'VIDEO' | 'DOCUMENT' =
      kind === 'VIDEO' || a.mimeType?.startsWith('video/')
        ? 'VIDEO'
        : kind === 'IMAGE' || a.mimeType?.startsWith('image/')
          ? 'IMAGE'
          : 'DOCUMENT';
    assets.push({
      uri: a.uri,
      name: a.name || decodeURIComponent(a.uri.split('/').pop() || ''),
      mimeType: a.mimeType,
      fallbackKind: inferredKind,
    });
  }

  const copiedPaths: string[] = [];
  const existingPaths = new Set<string>(uriMap.keys());
  const cleanPrefix = targetSubDir ? targetSubDir.replace(/^\/+|\/+$/g, '') : '';

  for (const asset of assets) {
    const relPath = resolveUniqueUploadPath({
      rawName: asset.name,
      fallbackKind: asset.fallbackKind,
      mimeType: asset.mimeType,
      existingPaths,
      subDir: cleanPrefix,
    });
    existingPaths.add(relPath);

    let b64 = '';
    if (isWebSimulator()) {
      try {
        const res = await fetch(asset.uri);
        const buf = await res.arrayBuffer();
        b64 = uint8ArrayToBase64(new Uint8Array(buf));
      } finally {
        if (asset.uri.startsWith('blob:')) {
          URL.revokeObjectURL(asset.uri);
        }
      }
    } else {
      try {
        b64 = await FileSystem.readAsStringAsync(asset.uri, {
          encoding: FileSystem.EncodingType.Base64,
        });
      } catch {
        const safeBase = relPath.split('/').pop() || 'file';
        const tmpUri = `${FileSystem.cacheDirectory ?? ''}pick_${Date.now()}_${safeBase}`;
        try {
          await FileSystem.copyAsync({ from: asset.uri, to: tmpUri });
          b64 = await FileSystem.readAsStringAsync(tmpUri, {
            encoding: FileSystem.EncodingType.Base64,
          });
        } catch {
          // Fallback cuối cho Expo Go / Android OEM khi SAF chặn FileSystem: đọc luồng content:// qua fetch()
          const res = await fetch(asset.uri);
          if (!res.ok) {
            throw new Error(`Không thể đọc file "${safeBase}" (HTTP ${res.status}).`);
          }
          const buf = await res.arrayBuffer();
          b64 = uint8ArrayToBase64(new Uint8Array(buf));
        } finally {
          await FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => undefined);
        }
      } finally {
        const cacheDir = FileSystem.cacheDirectory;
        if (cacheDir && asset.uri.startsWith(cacheDir)) {
          await FileSystem.deleteAsync(asset.uri, { idempotent: true }).catch(() => undefined);
        }
      }
    }

    await writePlatformFile(directoryUri, uriMap, relPath, b64, true);
    copiedPaths.push(relPath);
  }

  return copiedPaths;
}
