/**
 * Adapter hệ thống tệp trên Android cho FolderSync Mobile:
 * - Sử dụng Expo FileSystem + Storage Access Framework (SAF) để đọc/ghi thư mục người dùng cấp quyền.
 * - Hỗ trợ streaming truyền tải trực tiếp qua LAN (`createDownloadResumable`, `createUploadTask`) và `DocumentPicker`.
 */
import { Linking, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import * as IntentLauncher from 'expo-intent-launcher';
import * as DocumentPicker from 'expo-document-picker';
import {
  LIST_FILE_NAME,
  createKeyedMutex,
  createKeyedSingleFlight,
  resolveUniqueUploadPath,
  shouldIgnoreSyncEntryName,
  type LanPeerInfo,
  type ReachableLanPeer,
} from '@foldersync/shared';

const { StorageAccessFramework } = FileSystem;
const LAN_AUTH_HEADER = 'x-foldersync-lan-token';
const NATIVE_CONFIG_FILE_URI = `${
  FileSystem.documentDirectory ?? 'file:///data/local/tmp/'
}foldersync-mobile-config.json`;

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = new Uint8Array(256);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  pdf: 'application/pdf',
  md: 'text/markdown',
  json: 'application/json',
  txt: 'text/plain',
  log: 'text/plain',
  csv: 'text/plain',
};

export interface PlatformFastFileMeta {
  relPath: string;
  size?: number;
  modifiedAt?: string;
}

export type MessengerUploadKind = 'IMAGE' | 'VIDEO' | 'MEDIA' | 'DOCUMENT';

/** Lỗi ném ra khi thư mục đồng bộ đã bị xóa hoặc mất quyền SAF. */
export class MissingLocalFolderError extends Error {
  public readonly code = 'MISSING_LOCAL_FOLDER';
  constructor(directoryUri: string) {
    super(`Thư mục đồng bộ không còn tồn tại hoặc mất quyền truy cập: ${directoryUri}`);
    this.name = 'MissingLocalFolderError';
  }
}

/** Lỗi ném ra khi người dùng mở một file có trong `list-file.md` nhưng chưa tải về máy cục bộ. */
export class FileNotLocalYetError extends Error {
  public readonly code = 'FILE_NOT_LOCAL_YET';
  constructor(relativePath: string) {
    super(`File "${relativePath}" chưa được tải về điện thoại.`);
    this.name = 'FileNotLocalYetError';
  }
}

export function getDefaultDesktopBridgeUrl(): string {
  return '';
}

export function getDefaultMobileDeviceName(): string {
  return 'Android-Phone';
}

/** Chuyển SAF `content://.../tree/...` hoặc `/document/...` URI thành nhãn thư mục thân thiện để hiển thị trên UI. */
export function formatDisplayFolderPath(uri: string): string {
  try {
    const decoded = decodeURIComponent(uri);
    const docMarker = '/document/';
    const treeMarker = '/tree/';
    const docIdx = decoded.lastIndexOf(docMarker);
    const treeIdx = decoded.lastIndexOf(treeMarker);
    const tail =
      docIdx >= 0
        ? decoded.slice(docIdx + docMarker.length)
        : treeIdx >= 0
          ? decoded.slice(treeIdx + treeMarker.length)
          : '';
    if (tail) {
      const colonIdx = tail.indexOf(':');
      if (colonIdx >= 0) {
        const root = tail.slice(0, colonIdx);
        const rel = tail.slice(colonIdx + 1).replace(/^\/+/, '');
        const rootLabel = root === 'primary' ? 'Bộ nhớ máy' : root;
        return rel ? `${rootLabel} / ${rel}` : rootLabel;
      }
      return tail;
    }
  } catch {
    // ignore decode errors
  }
  return uri;
}

/** Nhả luồng JS ngắn (`setTimeout 0`) để giao diện không bị đơ khi xử lý nhiều file liên tiếp. */
export function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function shouldIgnoreSyncFileName(name: string): boolean {
  return shouldIgnoreSyncEntryName(name, { ignoreListFile: false });
}

export function getMimeTypeFromFileName(relativePath: string): string {
  const ext = relativePath.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function makeCacheTempUri(prefix: string): string {
  return `${FileSystem.cacheDirectory ?? ''}${prefix}_${Date.now()}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function createIdleTimeout(idleTimeoutMs: number, onTimeout: () => void) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const reset = () => {
    clear();
    timer = setTimeout(() => {
      timedOut = true;
      onTimeout();
    }, idleTimeoutMs);
  };
  return { reset, clear, isTimedOut: () => timedOut };
}

/** Tính chính xác số byte gốc từ chuỗi Base64 trong O(1). */
export function getBase64ByteLength(base64: string): number {
  const clean = /\s/.test(base64) ? base64.replace(/[\r\n\s]/g, '') : base64;
  if (!clean) return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** Giải mã chuỗi Base64 sang `Uint8Array` thuần JS. */
export function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const clean = base64.replace(/[\r\n\s]/g, '');
  if (!clean) return new Uint8Array(new ArrayBuffer(0));
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const byteLength = Math.floor((clean.length * 3) / 4) - padding;
  const bytes = new Uint8Array(new ArrayBuffer(Math.max(0, byteLength)));
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const e1 = B64_LOOKUP[clean.charCodeAt(i)];
    const e2 = B64_LOOKUP[clean.charCodeAt(i + 1)];
    const e3 = B64_LOOKUP[clean.charCodeAt(i + 2)];
    const e4 = B64_LOOKUP[clean.charCodeAt(i + 3)];
    if (p < byteLength) bytes[p++] = (e1 << 2) | (e2 >> 4);
    if (p < byteLength) bytes[p++] = ((e2 & 15) << 4) | (e3 >> 2);
    if (p < byteLength) bytes[p++] = ((e3 & 3) << 6) | (e4 & 63);
  }
  return bytes;
}

/** Mã hóa mảng byte `Uint8Array` sang chuỗi Base64. */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b1 = bytes[i];
    const b2 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b3 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    result += B64_CHARS[b1 >> 2];
    result += B64_CHARS[((b1 & 3) << 4) | (b2 >> 4)];
    result += i + 1 < bytes.length ? B64_CHARS[((b2 & 15) << 2) | (b3 >> 6)] : '=';
    result += i + 2 < bytes.length ? B64_CHARS[b3 & 63] : '=';
  }
  return result;
}

/** Tính mã băm SHA-256 dạng hex từ dữ liệu Base64 bằng `expo-crypto`. */
export async function computeSha256HexFromBase64(base64Content: string): Promise<string> {
  const digestBuf = await Crypto.digest(
    Crypto.CryptoDigestAlgorithm.SHA256,
    base64ToUint8Array(base64Content),
  );
  const view = new Uint8Array(digestBuf);
  let hex = '';
  for (let i = 0; i < view.length; i++) hex += view[i].toString(16).padStart(2, '0');
  return hex;
}

export async function readRawMobileConfigJson(): Promise<string | null> {
  const info = await FileSystem.getInfoAsync(NATIVE_CONFIG_FILE_URI);
  return info.exists ? FileSystem.readAsStringAsync(NATIVE_CONFIG_FILE_URI) : null;
}

export async function writeRawMobileConfigJson(json: string): Promise<void> {
  await FileSystem.writeAsStringAsync(NATIVE_CONFIG_FILE_URI, json);
}

function extractFileNameFromSafUri(uri: string): string {
  const parts = decodeURIComponent(uri).split(/[/:]/);
  return parts[parts.length - 1] || 'unknown';
}

export async function requestSyncDirectoryUri(_suggestedLabel?: string): Promise<string | null> {
  const perm = await StorageAccessFramework.requestDirectoryPermissionsAsync();
  return perm.granted ? perm.directoryUri : null;
}

export async function copyDirectoryFilesFlat(fromDirUri: string, toDirUri: string): Promise<number> {
  let copiedCount = 0;
  const childUris = await StorageAccessFramework.readDirectoryAsync(fromDirUri);
  for (const fileUri of childUris) {
    const name = extractFileNameFromSafUri(fileUri);
    if (shouldIgnoreSyncFileName(name)) continue;
    try {
      const b64 = await FileSystem.readAsStringAsync(fileUri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      const destUri = await StorageAccessFramework.createFileAsync(
        toDirUri,
        name,
        'application/octet-stream',
      );
      await FileSystem.writeAsStringAsync(destUri, b64, {
        encoding: FileSystem.EncodingType.Base64,
      });
      copiedCount += 1;
    } catch {
      // Bỏ qua thư mục con hoặc mục không đọc được khi copy phẳng
    }
  }
  return copiedCount;
}

const ensureSubdirSingleFlight = createKeyedSingleFlight<string>();
const writeFileMutex = createKeyedMutex();

async function ensureNativeSafSubdirectory(parentDirUri: string, dirName: string): Promise<string> {
  const normalizedDirName = dirName.normalize('NFC');
  return ensureSubdirSingleFlight(`${parentDirUri}::${normalizedDirName}`, async () => {
    const children = await StorageAccessFramework.readDirectoryAsync(parentDirUri);
    for (const childUri of children) {
      if (extractFileNameFromSafUri(childUri).normalize('NFC') === normalizedDirName) {
        try {
          await StorageAccessFramework.readDirectoryAsync(childUri);
          return childUri;
        } catch {
          // Trùng tên với file thường
        }
      }
    }
    return StorageAccessFramework.makeDirectoryAsync(parentDirUri, dirName);
  });
}

/** Tạo hoặc lấy thư mục con SAF trực tiếp dưới `parentDirUri` (dùng khi tách thư mục con riêng). */
export function createNativeSafSubdirectory(parentDirUri: string, dirName: string): Promise<string> {
  return ensureNativeSafSubdirectory(parentDirUri, dirName);
}

/** Kiểm tra nhanh số lượng tệp sẵn có (bỏ qua `list-file.md` và file tạm) trong thư mục SAF vừa chọn. */
export async function inspectSafDirectoryExistingFiles(
  directoryUri: string,
): Promise<{ existingCount: number; samplePaths: string[] }> {
  const fast = await scanPlatformDirectoryFast(directoryUri, {
    requireExisting: true,
    includeStat: false,
  });
  return {
    existingCount: fast.fileMetaList.length,
    samplePaths: fast.fileMetaList.slice(0, 5).map((f) => f.relPath),
  };
}

async function resolveOrCreateParentUri(
  directoryUri: string,
  normalizedRelPath: string,
): Promise<{ parentUri: string; safKey: string }> {
  const parts = normalizedRelPath.split('/').filter(Boolean);
  const fileName = parts.pop() || normalizedRelPath;
  let parentUri = directoryUri;
  if (normalizedRelPath !== LIST_FILE_NAME) {
    for (const dirName of parts) {
      parentUri = await ensureNativeSafSubdirectory(parentUri, dirName);
    }
  }
  return {
    parentUri,
    safKey: normalizedRelPath === LIST_FILE_NAME ? LIST_FILE_NAME : fileName,
  };
}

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
    if (shouldIgnoreSyncFileName(name)) continue;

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
      // Không phải thư mục -> xử lý như file
    }

    uriMap.set(relPath, uri);
    let size: number | undefined;
    let modifiedAt: string | undefined;
    if (includeStat) {
      try {
        const info = await FileSystem.getInfoAsync(uri);
        if (info.exists) {
          if ('size' in info && typeof info.size === 'number') size = info.size;
          if ('modificationTime' in info && typeof info.modificationTime === 'number') {
            const rawMs =
              info.modificationTime < 1e12 ? info.modificationTime * 1000 : info.modificationTime;
            modifiedAt = new Date(rawMs).toISOString();
          }
        }
      } catch {
        // Bỏ qua lỗi stat trên một số SAF provider
      }
      if (++processedCount % 4 === 0) await yieldToUi();
    }
    fileMetaList.push({ relPath, size, modifiedAt });
  }
}

/** Quét nhanh cây thư mục SAF & `list-file.md` (không đọc Base64/SHA-256). */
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

  try {
    await StorageAccessFramework.readDirectoryAsync(directoryUri);
  } catch {
    if (options?.requireExisting) throw new MissingLocalFolderError(directoryUri);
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

/** Ghi file (UTF-8 hoặc Base64) vào SAF, tái sử dụng URI sẵn có để tránh tạo file trùng tên `file (1)`. */
export async function writePlatformFile(
  directoryUri: string,
  uriMap: Map<string, string>,
  relativePath: string,
  content: string,
  isBase64: boolean,
): Promise<string> {
  const normalizedRelPath = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const encoding = isBase64 ? FileSystem.EncodingType.Base64 : FileSystem.EncodingType.UTF8;

  return writeFileMutex(`${directoryUri}::${normalizedRelPath.normalize('NFC')}`, async () => {
    let existingUri = uriMap.get(normalizedRelPath);
    let resolvedParent: { parentUri: string; safKey: string } | null = null;
    if (!existingUri) {
      try {
        resolvedParent = await resolveOrCreateParentUri(directoryUri, normalizedRelPath);
        const normalizedSafKey = resolvedParent.safKey.normalize('NFC');
        const children = await StorageAccessFramework.readDirectoryAsync(resolvedParent.parentUri);
        const hit = children.find(
          (c) => extractFileNameFromSafUri(c).normalize('NFC') === normalizedSafKey,
        );
        if (hit) {
          existingUri = hit;
          uriMap.set(normalizedRelPath, hit);
        }
      } catch {
        // Fallback tạo mới bên dưới
      }
    }

    if (existingUri) {
      await FileSystem.writeAsStringAsync(existingUri, content, { encoding });
      return existingUri;
    }

    const { parentUri, safKey } =
      resolvedParent ?? (await resolveOrCreateParentUri(directoryUri, normalizedRelPath));
    const fileUri = await StorageAccessFramework.createFileAsync(
      parentUri,
      safKey,
      'application/octet-stream',
    );
    uriMap.set(normalizedRelPath, fileUri);
    await FileSystem.writeAsStringAsync(fileUri, content, { encoding });
    return fileUri;
  });
}

/** Tìm SAF URI thực tế của một `relativePath` nếu chưa có trong `uriMap` (trả `null` nếu file chưa tồn tại). */
export async function resolvePlatformFileUri(
  directoryUri: string,
  uriMap: Map<string, string>,
  relativePath: string,
): Promise<string | null> {
  const normalizedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const cached = uriMap.get(normalizedRel);
  if (cached) return cached;
  if (!directoryUri) return null;

  try {
    let currentDirUri = directoryUri;
    const segments = normalizedRel.split('/').filter(Boolean);
    for (let i = 0; i < segments.length; i++) {
      const children = await StorageAccessFramework.readDirectoryAsync(currentDirUri);
      const matched = children.find((u) => extractFileNameFromSafUri(u) === segments[i]);
      if (!matched) return null;
      if (i === segments.length - 1) {
        uriMap.set(normalizedRel, matched);
        return matched;
      }
      currentDirUri = matched;
    }
  } catch {
    // Bỏ qua lỗi truy vấn SAF
  }
  return null;
}

async function readSafWithEncoding(
  directoryUri: string,
  fileUri: string,
  relativePath: string,
  encoding: FileSystem.EncodingType,
): Promise<string> {
  const effectiveUri =
    fileUri || (await resolvePlatformFileUri(directoryUri, new Map(), relativePath));
  if (!effectiveUri) throw new FileNotLocalYetError(relativePath);
  return FileSystem.readAsStringAsync(effectiveUri, { encoding });
}

export function readPlatformFileBase64(
  directoryUri: string,
  fileUri: string,
  relativePath: string,
): Promise<string> {
  return readSafWithEncoding(directoryUri, fileUri, relativePath, FileSystem.EncodingType.Base64);
}

export function readPlatformFileText(
  directoryUri: string,
  fileUri: string,
  relativePath: string,
): Promise<string> {
  return readSafWithEncoding(directoryUri, fileUri, relativePath, FileSystem.EncodingType.UTF8);
}

export async function deletePlatformFile(
  _directoryUri: string,
  fileUri: string | undefined,
  _relativePath: string,
): Promise<void> {
  if (fileUri) {
    await StorageAccessFramework.deleteAsync(fileUri, { idempotent: true });
  }
}

/** Tải file từ URL (Drive hoặc LAN) ra cache tạm với idle timeout, trả về Base64 rồi xóa cache. */
export async function downloadUrlAsBase64(
  url: string,
  headers: Record<string, string>,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
  idleTimeoutMs = 15_000,
): Promise<string> {
  const tmpLocal = makeCacheTempUri('dl');
  onProgress?.(0, 0);
  let downloadResumable: ReturnType<typeof FileSystem.createDownloadResumable> | null = null;
  const idle = createIdleTimeout(idleTimeoutMs, () => {
    void downloadResumable?.cancelAsync().catch(() => undefined);
  });

  downloadResumable = FileSystem.createDownloadResumable(url, tmpLocal, { headers }, (dp) => {
    idle.reset();
    onProgress?.(dp.totalBytesWritten, dp.totalBytesExpectedToWrite > 0 ? dp.totalBytesExpectedToWrite : 0);
  });
  idle.reset();
  let dlRes: Awaited<ReturnType<typeof downloadResumable.downloadAsync>> | undefined;
  try {
    dlRes = await downloadResumable.downloadAsync();
    if (idle.isTimedOut()) {
      throw new Error(`Tải file bị ngắt do hết thời gian chờ (${idleTimeoutMs}ms).`);
    }
    if (!dlRes?.uri) throw new Error('Không thể tải file.');
    if (typeof dlRes.status === 'number' && dlRes.status >= 400) {
      throw new Error(`Tải file thất bại (HTTP ${dlRes.status}).`);
    }
    return await FileSystem.readAsStringAsync(dlRes.uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
  } finally {
    idle.clear();
    await FileSystem.deleteAsync(dlRes?.uri ?? tmpLocal, { idempotent: true });
  }
}

export async function getPlatformFreeDiskBytes(_directoryUri: string): Promise<number | null> {
  try {
    const free = await FileSystem.getFreeDiskStorageAsync();
    return typeof free === 'number' && Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

/** Dò song song các thiết bị cùng mạng LAN qua `/api/lan/ping` (timeout ~700ms). */
export async function probeMobileLanPeers(params: {
  selfDeviceName: string;
  peers: LanPeerInfo[];
  desktopBridgeUrl?: string;
  lanAuthSecret: string | null;
  timeoutMs?: number;
}): Promise<ReachableLanPeer[]> {
  const { selfDeviceName, peers, desktopBridgeUrl, lanAuthSecret, timeoutMs = 700 } = params;
  if (!lanAuthSecret) return [];

  const candidateEndpoints = new Map<string, string[]>();
  for (const peer of peers) {
    if (!peer.deviceName || peer.deviceName === selfDeviceName) continue;
    for (const rawEp of peer.endpoints) {
      const ep = rawEp.trim().replace(/\/+$/, '');
      if (ep && !candidateEndpoints.has(ep)) candidateEndpoints.set(ep, peer.zoneIds);
    }
  }
  const bridgeEp = desktopBridgeUrl?.trim().replace(/\/+$/, '');
  if (bridgeEp && !candidateEndpoints.has(bridgeEp)) candidateEndpoints.set(bridgeEp, []);
  if (candidateEndpoints.size === 0) return [];

  const settled = await Promise.all(
    [...candidateEndpoints.entries()].map(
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
          if (!data.ok || !data.deviceName || data.deviceName === selfDeviceName) return null;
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
    ),
  );

  const bestByDevice = new Map<string, ReachableLanPeer>();
  for (const item of settled) {
    if (!item) continue;
    const prev = bestByDevice.get(item.deviceName);
    if (!prev || item.latencyMs < prev.latencyMs) bestByDevice.set(item.deviceName, item);
  }
  return [...bestByDevice.values()].sort((a, b) => a.latencyMs - b.latencyMs);
}

export function downloadFromLanPeerAsBase64(params: {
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

/** Đẩy trực tiếp một file từ điện thoại sang peer LAN qua `FileSystem.createUploadTask` (streaming native). */
export async function uploadFileToLanPeer(params: {
  endpoint: string;
  lanAuthSecret: string;
  zoneId: string;
  relativePath: string;
  fileUri: string;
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

  const targetTotal = params.expectedFileBytes ?? 0;
  params.onProgress?.(0, targetTotal);

  let localFileUri = params.fileUri;
  let tempCacheUri: string | null = null;
  if (!localFileUri.startsWith('file://')) {
    tempCacheUri = makeCacheTempUri('lan_up');
    await FileSystem.copyAsync({ from: params.fileUri, to: tempCacheUri });
    localFileUri = tempCacheUri;
  }

  let task: ReturnType<typeof FileSystem.createUploadTask> | null = null;
  const idle = createIdleTimeout(idleTimeoutMs, () => {
    void task?.cancelAsync().catch(() => undefined);
  });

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
        idle.reset();
        const denom = up.totalBytesExpectedToSend > 0 ? up.totalBytesExpectedToSend : targetTotal;
        params.onProgress?.(up.totalBytesSent, denom);
      },
    );
    idle.reset();
    const upRes = await task.uploadAsync();
    idle.clear();
    if (idle.isTimedOut()) {
      throw new Error(`Đẩy file qua LAN quá thời gian chờ (${idleTimeoutMs}ms).`);
    }
    if (!upRes) throw new Error('Không nhận được phản hồi khi gửi file qua LAN.');
    if (upRes.status === 409) return { ok: false, conflict: true };
    if (upRes.status === 507) return { ok: false, diskFull: true };
    if (upRes.status >= 200 && upRes.status < 300) {
      params.onProgress?.(targetTotal, targetTotal);
      return { ok: true };
    }
    throw new Error(`Đẩy file qua LAN thất bại (HTTP ${upRes.status}).`);
  } finally {
    idle.clear();
    if (tempCacheUri) {
      await FileSystem.deleteAsync(tempCacheUri, { idempotent: true }).catch(() => undefined);
    }
  }
}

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

/** Mở file bằng ứng dụng ngoài trên Android (chép sang cache FileProvider để cấp quyền đọc SAF). */
export async function openPlatformFileExternal(
  _directoryUri: string,
  fileUri: string | undefined,
  relativePath: string,
): Promise<void> {
  if (!fileUri) throw new Error('Không tìm thấy URI của file trên thiết bị.');
  const mimeType = getMimeTypeFromFileName(relativePath);
  const safeBaseName = (relativePath.split('/').pop() || 'file').replace(/[^\p{L}\p{N}._-]/gu, '_');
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
      flags: 1,
      type: mimeType,
    });
    return;
  }
  await Linking.openURL(contentUri);
}

/** Mở `DocumentPicker` (giữ nguyên tên file gốc) và chép các tệp được chọn vào thư mục đồng bộ. */
export async function pickAndCopyFilesToSyncFolder(options: {
  directoryUri: string;
  uriMap: Map<string, string>;
  targetSubDir?: string;
  kind: MessengerUploadKind;
}): Promise<string[]> {
  const { directoryUri, uriMap, targetSubDir, kind } = options;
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
  if (docRes.canceled || !docRes.assets || docRes.assets.length === 0) return [];

  const copiedPaths: string[] = [];
  const existingPaths = new Set<string>(uriMap.keys());
  const cleanPrefix = targetSubDir ? targetSubDir.replace(/^\/+|\/+$/g, '') : '';

  for (const a of docRes.assets) {
    const fallbackKind: 'IMAGE' | 'VIDEO' | 'DOCUMENT' =
      kind === 'VIDEO' || a.mimeType?.startsWith('video/')
        ? 'VIDEO'
        : kind === 'IMAGE' || a.mimeType?.startsWith('image/')
          ? 'IMAGE'
          : 'DOCUMENT';
    const rawName = a.name || decodeURIComponent(a.uri.split('/').pop() || '');
    const relPath = resolveUniqueUploadPath({
      rawName,
      fallbackKind,
      mimeType: a.mimeType,
      existingPaths,
      subDir: cleanPrefix,
    });
    existingPaths.add(relPath);

    let b64 = '';
    try {
      b64 = await FileSystem.readAsStringAsync(a.uri, {
        encoding: FileSystem.EncodingType.Base64,
      });
    } catch {
      const safeBase = relPath.split('/').pop() || 'file';
      const tmpUri = makeCacheTempUri('pick');
      try {
        await FileSystem.copyAsync({ from: a.uri, to: tmpUri });
        b64 = await FileSystem.readAsStringAsync(tmpUri, {
          encoding: FileSystem.EncodingType.Base64,
        });
      } catch {
        const res = await fetch(a.uri);
        if (!res.ok) throw new Error(`Không thể đọc file "${safeBase}" (HTTP ${res.status}).`);
        b64 = uint8ArrayToBase64(new Uint8Array(await res.arrayBuffer()));
      } finally {
        await FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => undefined);
      }
    } finally {
      const cacheDir = FileSystem.cacheDirectory;
      if (cacheDir && a.uri.startsWith(cacheDir)) {
        await FileSystem.deleteAsync(a.uri, { idempotent: true }).catch(() => undefined);
      }
    }

    await writePlatformFile(directoryUri, uriMap, relPath, b64, true);
    copiedPaths.push(relPath);
  }

  return copiedPaths;
}
