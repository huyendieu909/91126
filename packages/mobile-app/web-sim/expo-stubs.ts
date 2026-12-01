/**
 * Tập hợp các stub giả lập module Expo SDK (`expo-status-bar`, `expo-file-system/legacy`,
 * `expo-crypto`, `expo-intent-launcher`, `expo-image-picker`, `expo-document-picker`)
 * giúp `packages/mobile-app` biên dịch và chạy trực tiếp trên trình duyệt trong Web Simulator.
 */
import React from 'react';

/** Stub `StatusBar` của Expo (không cần render trên trình duyệt). */
export const StatusBar: React.FC<{ style?: string }> = () => null;

export const EncodingType = {
  UTF8: 'utf8',
  Base64: 'base64',
} as const;

export const FileSystemUploadType = {
  BINARY_CONTENT: 0,
  MULTIPART: 1,
} as const;

export const documentDirectory = 'file:///sim/';
export const cacheDirectory = 'file:///sim/cache/';

/**
 * Stub `StorageAccessFramework` — trong Web Simulator mọi thao tác đọc/ghi thực tế đi qua `/__mobile_dev_fs/*`,
 * nên các hàm SAF chỉ trả về giá trị rỗng an toàn để thỏa mãn import.
 */
export const StorageAccessFramework = {
  async requestDirectoryPermissionsAsync() {
    return { granted: false, directoryUri: '' };
  },
  async readDirectoryAsync(): Promise<string[]> {
    return [];
  },
  async createFileAsync(): Promise<string> {
    return '';
  },
  async deleteAsync(): Promise<void> {},
};

/** Stub `FileSystem.getInfoAsync`. */
export async function getInfoAsync() {
  return { exists: false };
}

/** Stub `FileSystem.readAsStringAsync`. */
export async function readAsStringAsync(): Promise<string> {
  return '';
}

/** Stub `FileSystem.writeAsStringAsync`. */
export async function writeAsStringAsync(): Promise<void> {}

/** Stub `FileSystem.downloadAsync`. */
export async function downloadAsync() {
  return { uri: '' };
}

/** Stub `FileSystem.createDownloadResumable`. */
export function createDownloadResumable(
  _uri: string,
  fileUri: string,
  _options?: unknown,
  _callback?: (data: { totalBytesWritten: number; totalBytesExpectedToWrite: number }) => void,
) {
  return {
    fileUri,
    async downloadAsync() {
      return { uri: fileUri, status: 200 };
    },
    async cancelAsync() {},
  };
}

/** Stub `FileSystem.createUploadTask`. */
export function createUploadTask(
  _url: string,
  _fileUri: string,
  _options?: unknown,
  _callback?: (data: { totalBytesSent: number; totalBytesExpectedToSend: number }) => void,
) {
  return {
    async uploadAsync() {
      return { status: 200, body: '{"ok":true}', headers: {}, mimeType: 'application/json' };
    },
    async cancelAsync() {},
  };
}

/** Stub `FileSystem.deleteAsync`. */
export async function deleteAsync(): Promise<void> {}

/** Stub `FileSystem.makeDirectoryAsync`. */
export async function makeDirectoryAsync(): Promise<void> {}

/** Stub `FileSystem.copyAsync`. */
export async function copyAsync(): Promise<void> {}

/** Stub `FileSystem.getContentUriAsync`. */
export async function getContentUriAsync(uri: string): Promise<string> {
  return uri;
}

/** Stub `FileSystem.getFreeDiskStorageAsync` (mặc định giả lập 10 GB trống trên trình duyệt). */
export async function getFreeDiskStorageAsync(): Promise<number> {
  return 10 * 1024 * 1024 * 1024;
}

export const CryptoDigestAlgorithm = {
  SHA256: 'SHA-256',
} as const;

/** Giả lập `Crypto.digest` bằng Web Crypto API (`crypto.subtle.digest`) trên trình duyệt. */
export async function digest(
  _algorithm: string,
  data: Uint8Array<ArrayBuffer>,
): Promise<ArrayBuffer> {
  return globalThis.crypto.subtle.digest('SHA-256', data);
}

/** Stub `IntentLauncher.startActivityAsync` (trên web mở file bằng tab mới thay vì Intent Android). */
export async function startActivityAsync(): Promise<{ resultCode: number }> {
  return { resultCode: 0 };
}

export const MediaTypeOptions = {
  All: 'All',
  Images: 'Images',
  Videos: 'Videos',
} as const;

/** Stub xin quyền thư viện ảnh (trình duyệt luôn cấp phép khi người dùng tự chọn file). */
export async function requestMediaLibraryPermissionsAsync(): Promise<{ granted: boolean }> {
  return { granted: true };
}

/**
 * Mở hộp thoại chọn file của trình duyệt bằng thẻ `<input type="file">` ẩn.
 * Dùng thêm sự kiện `window.focus` kèm timeout 500ms để phát hiện trường hợp người dùng bấm Cancel
 * (vì trình duyệt không luôn bắn `onchange` khi đóng hộp thoại).
 */
function pickBrowserFiles(
  accept: string,
  multiple = true,
): Promise<Array<{ uri: string; fileName: string; name: string; mimeType: string; size: number }>> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    let settled = false;
    const finish = (files: FileList | null) => {
      if (settled) return;
      settled = true;
      if (!files || files.length === 0) {
        resolve([]);
        return;
      }
      const list = Array.from(files).map((f) => ({
        uri: URL.createObjectURL(f),
        fileName: f.name,
        name: f.name,
        mimeType: f.type || 'application/octet-stream',
        size: f.size,
      }));
      resolve(list);
    };
    input.onchange = () => finish(input.files);
    window.addEventListener(
      'focus',
      () => {
        setTimeout(() => {
          if (!settled) finish(input.files);
        }, 500);
      },
      { once: true },
    );
    input.click();
  });
}

/** Giả lập `ImagePicker.launchImageLibraryAsync` bằng hộp thoại chọn ảnh/video của trình duyệt. */
export async function launchImageLibraryAsync(options?: {
  mediaTypes?: string | string[];
  allowsMultipleSelection?: boolean;
}) {
  const mt = Array.isArray(options?.mediaTypes)
    ? options.mediaTypes.join(',')
    : String(options?.mediaTypes ?? '');
  const hasImg = mt.includes('images') || mt === MediaTypeOptions.Images || mt === MediaTypeOptions.All;
  const hasVid = mt.includes('videos') || mt === MediaTypeOptions.Videos || mt === MediaTypeOptions.All;
  const accept =
    hasImg && !hasVid
      ? 'image/*'
      : hasVid && !hasImg
        ? 'video/*'
        : 'image/*,video/*';
  const picked = await pickBrowserFiles(accept, options?.allowsMultipleSelection ?? true);
  if (picked.length === 0) {
    return { canceled: true, assets: null };
  }
  return {
    canceled: false,
    assets: picked,
  };
}

/** Giả lập `DocumentPicker.getDocumentAsync` bằng hộp thoại chọn tệp của trình duyệt (hỗ trợ lọc MIME). */
export async function getDocumentAsync(options?: {
  type?: string | string[];
  multiple?: boolean;
  copyToCacheDirectory?: boolean;
}) {
  const accept = Array.isArray(options?.type)
    ? options.type.join(',')
    : options?.type || '*/*';
  const picked = await pickBrowserFiles(accept, options?.multiple ?? true);
  if (picked.length === 0) {
    return { canceled: true, assets: null };
  }
  return {
    canceled: false,
    assets: picked,
  };
}
