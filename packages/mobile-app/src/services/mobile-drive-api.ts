/**
 * Các hàm gọi trực tiếp Google Drive API v3 và Telegram Bot API cho FolderSync Mobile.
 */
import {
  DEFAULT_ZONE_ID,
  ZONES_REGISTRY_FILE_NAME,
  isCloudQuotaExceededError,
  parseZonesRegistry,
  serializeZonesRegistry,
  type ZonesRegistryDocument,
} from '@foldersync/shared';
import type { MobileAppState } from '../storage/mobile-config';

export const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
export const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const WORKSPACE_FOLDER_NAME = '.FolderSync_Workspace';

/** Tìm ID đầu tiên khớp truy vấn trên Google Drive, trả `null` nếu không có. */
export async function driveSearchFirstId(token: string, query: string): Promise<string | null> {
  const res = await fetch(
    `${DRIVE_FILES_API}?q=${encodeURIComponent(query)}&fields=files(id,name)&spaces=drive`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { files?: Array<{ id: string }> };
  return data.files?.[0]?.id ?? null;
}

/** Xóa một file hoặc thư mục trên Google Drive (bỏ qua nếu ID rỗng/`'-'` hoặc lỗi mạng). */
export async function driveDeleteFile(token: string, fileId?: string | null): Promise<void> {
  if (!fileId || fileId === '-') return;
  await fetch(`${DRIVE_FILES_API}/${fileId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => undefined);
}

/** Tải nội dung text của một file trên Google Drive theo `fileId`. */
export async function driveDownloadText(
  token: string,
  fileId: string,
): Promise<{ ok: boolean; status: number; text: string }> {
  const res = await fetch(`${DRIVE_FILES_API}/${fileId}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return { ok: res.ok, status: res.status, text: res.ok ? await res.text() : '' };
}

/** Tìm hoặc tạo mới thư mục gốc `.FolderSync_Workspace` trên Google Drive. */
export async function ensureDriveWorkspace(state: MobileAppState): Promise<string> {
  if (state.googleAuth.driveRootFolderId) return state.googleAuth.driveRootFolderId;
  const token = state.googleAuth.accessToken;
  if (!token) throw new Error('Thiếu Google Access Token.');

  const existingId = await driveSearchFirstId(
    token,
    `name = '${WORKSPACE_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
  );
  if (existingId) return existingId;

  const createRes = await fetch(DRIVE_FILES_API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: WORKSPACE_FOLDER_NAME,
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
  return ((await createRes.json()) as { id: string }).id;
}

/** Tìm hoặc tạo thư mục `Zone_<zoneId>` trên Drive (Default Zone dùng thẳng `rootFolderId`). */
export async function ensureZoneDriveFolder(
  token: string,
  rootFolderId: string,
  zoneId: string,
  zoneName: string,
): Promise<string> {
  if (!zoneId || zoneId === DEFAULT_ZONE_ID) return rootFolderId;
  const folderDisplayName = `Zone_${zoneId}`;
  const existingId = await driveSearchFirstId(
    token,
    `name = '${folderDisplayName}' and '${rootFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
  );
  if (existingId) return existingId;

  const createRes = await fetch(DRIVE_FILES_API, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: folderDisplayName,
      description: zoneName,
      parents: [rootFolderId],
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
  return ((await createRes.json()) as { id: string }).id;
}

/** Upload nội dung text hoặc Base64 lên Drive dạng multipart (có theo dõi tiến độ qua XHR). */
export async function uploadTextOrBase64ToDrive(
  token: string,
  fileName: string,
  mimeType: string,
  content: string,
  isBase64: boolean,
  parentFolderId: string,
  existingFileId?: string,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
  expectedFileBytes?: number,
): Promise<string> {
  const boundary = `foldersync_mobile_${Date.now()}`;
  const metadata = existingFileId ? { name: fileName } : { name: fileName, parents: [parentFolderId] };
  const body = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    `Content-Type: ${mimeType}`,
    ...(isBase64 ? ['Content-Transfer-Encoding: base64'] : []),
    '',
    content,
    `--${boundary}--`,
  ].join('\r\n');

  const url = existingFileId
    ? `${DRIVE_UPLOAD_API}/${existingFileId}?uploadType=multipart&fields=id`
    : `${DRIVE_UPLOAD_API}?uploadType=multipart&fields=id`;
  const method = existingFileId ? 'PATCH' : 'POST';

  if (onProgress && typeof XMLHttpRequest !== 'undefined') {
    const targetTotal = expectedFileBytes && expectedFileBytes > 0 ? expectedFileBytes : content.length;
    onProgress(0, targetTotal);
    return new Promise<string>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method, url, true);
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.setRequestHeader('Content-Type', `multipart/related; boundary=${boundary}`);
      xhr.upload.onprogress = (ev) => {
        const total = ev.lengthComputable && ev.total > 0 ? ev.total : body.length;
        const ratio = total > 0 ? Math.min(1, ev.loaded / total) : 0;
        onProgress(Math.round(ratio * targetTotal), targetTotal);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(targetTotal, targetTotal);
          try {
            resolve((JSON.parse(xhr.responseText) as { id: string }).id);
          } catch {
            reject(new Error('Không thể phân tích phản hồi JSON từ Google Drive.'));
          }
        } else if (isCloudQuotaExceededError(xhr.responseText)) {
          reject(
            new Error(
              'Google Drive đã đầy dung lượng (storageQuotaExceeded). Hãy dọn bớt Google Drive, kiểm tra xem có thiết bị nào đang đầy bộ nhớ/offline làm kẹt tự dọn relay không, hoặc chuyển tạm sang chế độ Chỉ mạng LAN.',
            ),
          );
        } else {
          reject(new Error(`Upload Google Drive thất bại (${xhr.status}): ${xhr.responseText}`));
        }
      };
      xhr.onerror = () => reject(new Error('Lỗi kết nối mạng khi upload lên Google Drive.'));
      xhr.send(body);
    });
  }

  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });
  if (!res.ok) {
    const errText = await res.text();
    if (isCloudQuotaExceededError(errText)) {
      throw new Error(
        'Google Drive đã đầy dung lượng (storageQuotaExceeded). Hãy dọn bớt Google Drive, kiểm tra xem có thiết bị nào đang đầy bộ nhớ/offline làm kẹt tự dọn relay không, hoặc chuyển tạm sang chế độ Chỉ mạng LAN.',
      );
    }
    throw new Error(`Upload Google Drive thất bại: ${errText}`);
  }
  return ((await res.json()) as { id: string }).id;
}

/** Đọc `zones-registry.json` trên Google Drive. */
export async function readDriveZonesRegistry(
  token: string,
  rootFolderId: string,
): Promise<{ doc: ZonesRegistryDocument; fileId: string | null }> {
  const fileId = await driveSearchFirstId(
    token,
    `name = '${ZONES_REGISTRY_FILE_NAME}' and '${rootFolderId}' in parents and trashed = false`,
  );
  if (!fileId) return { doc: { updatedAt: new Date(0).toISOString(), zones: [] }, fileId: null };
  const dl = await driveDownloadText(token, fileId);
  if (!dl.ok) return { doc: { updatedAt: new Date(0).toISOString(), zones: [] }, fileId };
  return { doc: parseZonesRegistry(dl.text), fileId };
}

/** Đọc -> chỉnh sửa -> ghi lại `zones-registry.json` trên Google Drive. */
export async function updateDriveZonesRegistry(
  token: string,
  rootFolderId: string,
  mutator: (doc: ZonesRegistryDocument) => boolean | void,
): Promise<{ doc: ZonesRegistryDocument; fileId: string | null; written: boolean }> {
  const { doc, fileId } = await readDriveZonesRegistry(token, rootFolderId);
  const shouldWrite = mutator(doc);
  if (shouldWrite === false) return { doc, fileId, written: false };
  doc.updatedAt = new Date().toISOString();
  const nextId = await uploadTextOrBase64ToDrive(
    token,
    ZONES_REGISTRY_FILE_NAME,
    'application/json',
    serializeZonesRegistry(doc),
    false,
    rootFolderId,
    fileId ?? undefined,
  );
  return { doc, fileId: nextId, written: true };
}

/** Gửi tin nhắn thông báo qua Telegram Bot nếu đã bật và cấu hình đủ Token + Chat ID. */
export async function sendMobileTelegramMessage(
  telegramBot: MobileAppState['telegramBot'],
  text: string,
): Promise<void> {
  if (!telegramBot.enabled || !telegramBot.botToken || !telegramBot.chatId) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${telegramBot.botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: telegramBot.chatId, text }),
    });
    if (!res.ok) {
      console.warn('[FolderSync][Telegram] Gửi thông báo thất bại:', await res.text());
    }
  } catch (err) {
    console.warn('[FolderSync][Telegram] Lỗi kết nối Telegram:', err);
  }
}
