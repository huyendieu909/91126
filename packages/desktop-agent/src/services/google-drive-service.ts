/**
 * @module google-drive-service
 * Quản lý xác thực Google OAuth2 và thao tác lưu trữ trên Google Drive API v3.
 * Đóng vai trò trạm trung chuyển (cloud relay) cho `list-file.md`, `zones-registry.json` và các file dữ liệu theo từng vùng đồng bộ.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_ZONE_ID,
  DEFAULT_ZONE_NAME,
  LIST_FILE_NAME,
  ZONES_REGISTRY_FILE_NAME,
  isCloudQuotaExceededError,
  parseListFile,
  parseZonesRegistry,
  serializeListFile,
  serializeZonesRegistry,
  type ListFileDocument,
  type ZonesRegistryDocument,
} from '@foldersync/shared';
import type { ConfigService } from './config-service.js';
import type { CloudStorageProvider, TransferProgressCallback } from './cloud-storage.js';

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_ENDPOINT = 'https://www.googleapis.com/oauth2/v2/userinfo';
const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';

export const WORKSPACE_FOLDER_NAME = '.FolderSync_Workspace';

export const GOOGLE_OAUTH_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/drive.file',
].join(' ');

/**
 * Dịch vụ xử lý luồng OAuth2 với Google: tạo URL đăng nhập, đổi authorization code lấy token,
 * tự động làm mới access token khi sắp hết hạn và ngắt kết nối tài khoản.
 */
export class GoogleOAuthService {
  constructor(private readonly configService: ConfigService) {}

  /** Lấy cặp Client ID / Client Secret, ưu tiên từ config cục bộ rồi mới fallback sang biến môi trường. */
  private async getCredentials(): Promise<{ clientId: string; clientSecret: string }> {
    const cfg = await this.configService.loadConfig();
    const clientId = cfg.googleAuth.clientId || process.env.GOOGLE_CLIENT_ID || '';
    const clientSecret =
      cfg.googleAuth.clientSecret || process.env.GOOGLE_CLIENT_SECRET || '';

    if (!clientId || !clientSecret) {
      throw new Error(
        'Chưa cấu hình GOOGLE_CLIENT_ID và GOOGLE_CLIENT_SECRET trong file .env ở thư mục gốc của dự án.',
      );
    }

    return { clientId, clientSecret };
  }

  /**
   * Tạo URL ủy quyền Google OAuth2 cho bước đăng nhập từ trình duyệt.
   * Ép `access_type=offline` và `prompt=consent` để Google luôn cấp `refresh_token` phục vụ chạy nền dài hạn.
   */
  public async getAuthorizationUrl(redirectUri: string): Promise<string> {
    const { clientId } = await this.getCredentials();
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GOOGLE_OAUTH_SCOPES,
      access_type: 'offline',
      prompt: 'consent',
    });

    return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
  }

  /**
   * Đổi `code` từ OAuth callback lấy `access_token` và `refresh_token`, đồng thời lấy thông tin hồ sơ người dùng.
   */
  public async exchangeCode(code: string, redirectUri: string): Promise<void> {
    const { clientId, clientSecret } = await this.getCredentials();

    const body = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });

    const tokenRes = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      throw new Error(`Lỗi xác thực Google OAuth2: ${errText}`);
    }

    const tokenData = (await tokenRes.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in: number;
    };

    // Trừ sẵn buffer 60 giây để chủ động làm mới token trước khi hết hạn thật, tránh lỗi 401 giữa chừng khi đang truyền file.
    const expiryDate = Date.now() + (tokenData.expires_in - 60) * 1000;

    // Fetch user profile
    let email: string | null = null;
    let displayName: string | null = null;

    const userRes = await fetch(GOOGLE_USERINFO_ENDPOINT, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });

    if (userRes.ok) {
      const profile = (await userRes.json()) as { email?: string; name?: string };
      email = profile.email ?? null;
      displayName = profile.name ?? null;
    }

    const current = await this.configService.loadConfig();

    await this.configService.saveConfig({
      googleAuth: {
        email,
        displayName,
        accessToken: tokenData.access_token,
        // Google chỉ trả refresh_token ở lần consent đầu tiên, nên phải giữ lại token cũ nếu response mới không có.
        refreshToken: tokenData.refresh_token ?? current.googleAuth.refreshToken,
        expiryDate,
      },
    });
  }

  /**
   * Trả về access token còn hiệu lực; tự động dùng `refresh_token` để xin cấp lại nếu đã chạm ngưỡng hết hạn (đã tính buffer 60s).
   */
  public async getValidAccessToken(): Promise<string> {
    const cfg = await this.configService.loadConfig();
    const { accessToken, refreshToken, expiryDate } = cfg.googleAuth;

    if (accessToken && expiryDate && Date.now() < expiryDate) {
      return accessToken;
    }

    if (!refreshToken) {
      if (accessToken) return accessToken;
      throw new Error('Chưa đăng nhập tài khoản Google.');
    }

    const { clientId, clientSecret } = await this.getCredentials();
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });

    const res = await fetch(GOOGLE_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Không thể làm mới phiên Google OAuth2: ${errText}`);
    }

    const refreshed = (await res.json()) as {
      access_token: string;
      expires_in: number;
    };

    // Tiếp tục áp dụng buffer 60 giây cho token mới làm mới.
    const nextExpiry = Date.now() + (refreshed.expires_in - 60) * 1000;
    await this.configService.saveConfig({
      googleAuth: {
        accessToken: refreshed.access_token,
        expiryDate: nextExpiry,
      },
    });

    return refreshed.access_token;
  }

  /** Xóa toàn bộ token và ID thư mục/chỉ mục Drive đã lưu khi người dùng đăng xuất Google. */
  public async disconnect(): Promise<void> {
    await this.configService.saveConfig({
      googleAuth: {
        email: null,
        displayName: null,
        accessToken: null,
        refreshToken: null,
        expiryDate: null,
        driveRootFolderId: null,
        listFileDriveId: null,
      },
    });
  }
}

/**
 * Triển khai `CloudStorageProvider` trên Google Drive:
 * tổ chức không gian làm việc `.FolderSync_Workspace`, cô lập từng vùng qua `Zone_<id>`,
 * đọc/ghi chỉ mục `list-file.md` & `zones-registry.json`, và truyền tải file dạng streaming theo chunk.
 */
export class GoogleDriveProvider implements CloudStorageProvider {
  constructor(
    private readonly configService: ConfigService,
    private readonly oauthService: GoogleOAuthService,
  ) {}

  /** Kiểm tra thiết bị đã có access/refresh token để sẵn sàng kết nối Drive hay chưa. */
  public async isReady(): Promise<boolean> {
    const cfg = await this.configService.loadConfig();
    return Boolean(cfg.googleAuth.accessToken || cfg.googleAuth.refreshToken);
  }

  /**
   * Đảm bảo thư mục gốc `.FolderSync_Workspace` tồn tại trên Google Drive.
   * Cache `driveRootFolderId` vào config để các lần gọi sau không phải query lại Drive API.
   */
  public async ensureWorkspaceFolder(): Promise<string> {
    const cfg = await this.configService.loadConfig();
    if (cfg.googleAuth.driveRootFolderId) {
      return cfg.googleAuth.driveRootFolderId;
    }

    const token = await this.oauthService.getValidAccessToken();
    const query = `name = '${WORKSPACE_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    const searchUrl = `${DRIVE_FILES_API}?q=${encodeURIComponent(query)}&fields=files(id,name)&spaces=drive`;

    const searchRes = await fetch(searchUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!searchRes.ok) {
      throw new Error(`Lỗi tìm kiếm thư mục trên Google Drive: ${await searchRes.text()}`);
    }

    const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
    if (searchData.files && searchData.files.length > 0) {
      const folderId = searchData.files[0].id;
      await this.configService.saveConfig({
        googleAuth: { driveRootFolderId: folderId },
      });
      return folderId;
    }

    // Create workspace folder
    const createRes = await fetch(DRIVE_FILES_API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: WORKSPACE_FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    });

    if (!createRes.ok) {
      throw new Error(`Không thể tạo thư mục trên Google Drive: ${await createRes.text()}`);
    }

    const created = (await createRes.json()) as { id: string };
    await this.configService.saveConfig({
      googleAuth: { driveRootFolderId: created.id },
    });

    return created.id;
  }

  /**
   * Lấy hoặc tạo thư mục lưu trữ cho một vùng đồng bộ trên Drive.
   * Vùng mặc định (`DEFAULT_ZONE_ID`) dùng thẳng `.FolderSync_Workspace` để tương thích ngược;
   * các vùng khác được đặt trong thư mục con `Zone_<zoneId>` để cô lập dữ liệu và `list-file.md`.
   */
  public async ensureZoneFolder(
    zoneId = DEFAULT_ZONE_ID,
    zoneName = DEFAULT_ZONE_NAME,
  ): Promise<string> {
    const rootFolderId = await this.ensureWorkspaceFolder();
    if (!zoneId || zoneId === DEFAULT_ZONE_ID) {
      return rootFolderId;
    }

    const cfg = await this.configService.loadConfig();
    const existingZone = cfg.zones?.find((z) => z.zoneId === zoneId);
    if (existingZone?.driveFolderId) {
      return existingZone.driveFolderId;
    }

    const token = await this.oauthService.getValidAccessToken();
    const folderDisplayName = `Zone_${zoneId}`;
    const query = `name = '${folderDisplayName}' and '${rootFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    const searchUrl = `${DRIVE_FILES_API}?q=${encodeURIComponent(query)}&fields=files(id,name)&spaces=drive`;

    const searchRes = await fetch(searchUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (searchRes.ok) {
      const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
      if (searchData.files && searchData.files.length > 0) {
        return searchData.files[0].id;
      }
    }

    const createRes = await fetch(DRIVE_FILES_API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: folderDisplayName,
        description: zoneName,
        parents: [rootFolderId],
        mimeType: 'application/vnd.google-apps.folder',
      }),
    });

    if (!createRes.ok) {
      throw new Error(`Không thể tạo thư mục Vùng (${zoneName}) trên Google Drive: ${await createRes.text()}`);
    }

    const created = (await createRes.json()) as { id: string };
    return created.id;
  }

  /**
   * Xóa toàn bộ thư mục `Zone_<zoneId>` trên Drive khi vùng bị xóa theo đồng thuận.
   * Luôn chặn xóa `DEFAULT_ZONE_ID` và kiểm tra `targetFolderId !== rootFolderId` để không bao giờ xóa nhầm workspace gốc.
   */
  public async deleteZoneData(zoneId: string, driveFolderId?: string | null): Promise<void> {
    if (!zoneId || zoneId === DEFAULT_ZONE_ID) {
      return;
    }
    const rootFolderId = await this.ensureWorkspaceFolder();
    let targetFolderId = driveFolderId && driveFolderId !== rootFolderId ? driveFolderId : null;
    if (!targetFolderId) {
      const token = await this.oauthService.getValidAccessToken();
      const folderDisplayName = `Zone_${zoneId}`;
      const query = `name = '${folderDisplayName}' and '${rootFolderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
      const searchUrl = `${DRIVE_FILES_API}?q=${encodeURIComponent(query)}&fields=files(id,name)&spaces=drive`;
      const searchRes = await fetch(searchUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (searchRes.ok) {
        const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
        targetFolderId = searchData.files?.[0]?.id ?? null;
      }
    }
    if (targetFolderId && targetFolderId !== rootFolderId) {
      await this.deleteRemoteFile(targetFolderId);
    }
  }

  /** Đọc `zones-registry.json` ở thư mục gốc `.FolderSync_Workspace` để đồng bộ danh sách vùng và phiếu xóa giữa các thiết bị. */
  public async readZonesRegistry(): Promise<ZonesRegistryDocument> {
    const token = await this.oauthService.getValidAccessToken();
    const rootFolderId = await this.ensureWorkspaceFolder();
    const query = `name = '${ZONES_REGISTRY_FILE_NAME}' and '${rootFolderId}' in parents and trashed = false`;
    const url = `${DRIVE_FILES_API}?q=${encodeURIComponent(query)}&fields=files(id,name)&spaces=drive`;
    const searchRes = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!searchRes.ok) {
      return { updatedAt: new Date(0).toISOString(), zones: [] };
    }

    const searchData = (await searchRes.json()) as { files?: Array<{ id: string }> };
    const regFileId = searchData.files?.[0]?.id;
    if (!regFileId) {
      return { updatedAt: new Date(0).toISOString(), zones: [] };
    }

    const res = await fetch(`${DRIVE_FILES_API}/${regFileId}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      return { updatedAt: new Date(0).toISOString(), zones: [] };
    }

    return parseZonesRegistry(await res.text());
  }

  /** Ghi đè (hoặc tạo mới nếu chưa có) `zones-registry.json` trong `.FolderSync_Workspace`. */
  public async writeZonesRegistry(doc: ZonesRegistryDocument): Promise<void> {
    const token = await this.oauthService.getValidAccessToken();
    const rootFolderId = await this.ensureWorkspaceFolder();
    const query = `name = '${ZONES_REGISTRY_FILE_NAME}' and '${rootFolderId}' in parents and trashed = false`;
    const url = `${DRIVE_FILES_API}?q=${encodeURIComponent(query)}&fields=files(id,name)&spaces=drive`;
    const searchRes = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const searchData = searchRes.ok
      ? ((await searchRes.json()) as { files?: Array<{ id: string }> })
      : {};
    const existingId = searchData.files?.[0]?.id;

    const jsonBuffer = Buffer.from(serializeZonesRegistry(doc), 'utf-8');
    await this.uploadMultipartBuffer(
      token,
      ZONES_REGISTRY_FILE_NAME,
      'application/json',
      jsonBuffer,
      rootFolderId,
      existingId,
    );
  }

  /**
   * Tìm Drive file ID của `list-file.md` thuộc một vùng: ưu tiên đọc ID đã cache trong config,
   * nếu chưa có mới truy vấn Drive API và lưu lại cache.
   */
  private async findListFileId(
    folderId: string,
    token: string,
    zoneId = DEFAULT_ZONE_ID,
  ): Promise<string | null> {
    const cfg = await this.configService.loadConfig();
    if (!zoneId || zoneId === DEFAULT_ZONE_ID) {
      if (cfg.googleAuth.listFileDriveId) {
        return cfg.googleAuth.listFileDriveId;
      }
    } else {
      const zoneCfg = cfg.zones?.find((z) => z.zoneId === zoneId);
      if (zoneCfg?.listFileDriveId) {
        return zoneCfg.listFileDriveId;
      }
    }

    const query = `name = '${LIST_FILE_NAME}' and '${folderId}' in parents and trashed = false`;
    const url = `${DRIVE_FILES_API}?q=${encodeURIComponent(query)}&fields=files(id,name)&spaces=drive`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      throw new Error(`Lỗi tìm kiếm ${LIST_FILE_NAME} trên Drive: ${await res.text()}`);
    }

    const data = (await res.json()) as { files?: Array<{ id: string }> };
    if (data.files && data.files.length > 0) {
      const id = data.files[0].id;
      await this.persistZoneListFileId(zoneId, id);
      return id;
    }

    return null;
  }

  private async persistZoneListFileId(zoneId: string, fileId: string | null): Promise<void> {
    if (!zoneId || zoneId === DEFAULT_ZONE_ID) {
      await this.configService.saveConfig({
        googleAuth: { listFileDriveId: fileId },
      });
      return;
    }
    const cfg = await this.configService.loadConfig();
    if (Array.isArray(cfg.zones) && cfg.zones.some((z) => z.zoneId === zoneId)) {
      await this.configService.saveConfig({
        zones: cfg.zones.map((z) =>
          z.zoneId === zoneId ? { ...z, listFileDriveId: fileId } : z,
        ),
      });
    }
  }

  /** Đọc và parse `list-file.md` của vùng từ Drive; trả `null` nếu chưa tồn tại hoặc đã bị xóa (404). */
  public async readRemoteListFile(zoneId = DEFAULT_ZONE_ID): Promise<ListFileDocument | null> {
    const token = await this.oauthService.getValidAccessToken();
    const targetFolderId = await this.ensureZoneFolder(zoneId);
    const listFileId = await this.findListFileId(targetFolderId, token, zoneId);

    if (!listFileId) {
      return null;
    }

    const res = await fetch(`${DRIVE_FILES_API}/${listFileId}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (res.status === 404) {
      // Nếu file trên Drive bị xóa thủ công thì xóa luôn ID cache để lần ghi sau tạo lại file mới.
      await this.persistZoneListFileId(zoneId, null);
      return null;
    }

    if (!res.ok) {
      throw new Error(`Không thể đọc ${LIST_FILE_NAME} từ Drive: ${await res.text()}`);
    }

    const markdown = await res.text();
    return parseListFile(markdown);
  }

  /** Serialize và đẩy `list-file.md` của vùng lên Drive (PATCH nếu đã có ID, POST nếu tạo mới), rồi cập nhật cache ID. */
  public async writeRemoteListFile(
    doc: ListFileDocument,
    zoneId = DEFAULT_ZONE_ID,
  ): Promise<string> {
    const token = await this.oauthService.getValidAccessToken();
    const targetFolderId = await this.ensureZoneFolder(zoneId);
    const existingId = await this.findListFileId(targetFolderId, token, zoneId);
    const markdownBuffer = Buffer.from(serializeListFile(doc), 'utf-8');

    const fileId = await this.uploadMultipartBuffer(
      token,
      LIST_FILE_NAME,
      'text/markdown',
      markdownBuffer,
      targetFolderId,
      existingId ?? undefined,
    );

    await this.persistZoneListFileId(zoneId, fileId);

    return fileId;
  }

  /**
   * Đẩy một file từ máy lên thư mục vùng trên Google Drive.
   * Tên file trên Drive được làm phẳng bằng cách thay `/` -> `__` để tránh phải tạo cây thư mục con trên Drive,
   * còn đường dẫn tương đối chuẩn vẫn được lưu nguyên vẹn trong `list-file.md`.
   */
  public async uploadFile(
    localFilePath: string,
    relativePath: string,
    existingDriveFileId?: string,
    zoneId = DEFAULT_ZONE_ID,
    onProgress?: TransferProgressCallback,
  ): Promise<string> {
    const token = await this.oauthService.getValidAccessToken();
    const targetFolderId = await this.ensureZoneFolder(zoneId);
    const fileBuffer = await fs.readFile(localFilePath);

    // Store with flat safe name inside workspace folder while keeping exact path in list-file.md
    const driveDisplayName = relativePath.replace(/\//g, '__');
    // Giá trị '-' nghĩa là bản tạm trên trạm trung chuyển đã tự hủy, nên phải tạo mới thay vì PATCH theo ID cũ.
    const targetExistingId =
      existingDriveFileId && existingDriveFileId !== '-' ? existingDriveFileId : undefined;

    return this.uploadMultipartBuffer(
      token,
      driveDisplayName,
      'application/octet-stream',
      fileBuffer,
      targetFolderId,
      targetExistingId,
      onProgress,
    );
  }

  /**
   * Tải file từ Google Drive xuống `destinationPath`.
   * Ưu tiên đọc stream từng chunk và ghi trực tiếp qua `FileHandle` để tiết kiệm RAM và cập nhật tiến độ chính xác.
   */
  public async downloadFile(
    driveFileId: string,
    destinationPath: string,
    onProgress?: TransferProgressCallback,
  ): Promise<void> {
    const token = await this.oauthService.getValidAccessToken();
    const res = await fetch(`${DRIVE_FILES_API}/${driveFileId}?alt=media`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      throw new Error(`Không thể tải file (${driveFileId}) từ Google Drive: ${await res.text()}`);
    }

    await fs.mkdir(path.dirname(destinationPath), { recursive: true });

    const headerLen = Number(res.headers.get('content-length') || 0);
    const expectedTotal = Number.isFinite(headerLen) && headerLen > 0 ? headerLen : 0;
    onProgress?.(0, expectedTotal);

    if (res.body) {
      // Đọc stream và ghi tuần tự bằng FileHandle; luôn đóng handle trong `finally` để tránh rò rỉ file descriptor nếu mất mạng giữa chừng.
      const reader = res.body.getReader();
      const fh = await fs.open(destinationPath, 'w');
      let loaded = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            await fh.write(value);
            loaded += value.byteLength;
            onProgress?.(loaded, expectedTotal);
          }
        }
      } catch (err) {
        await fh.close().catch(() => undefined);
        await fs.rm(destinationPath, { force: true }).catch(() => undefined);
        throw err;
      }
      await fh.close();
      onProgress?.(loaded, expectedTotal > 0 ? expectedTotal : loaded);
      return;
    }

    // Fallback khi runtime không trả về ReadableStream ở `res.body`.
    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    await fs.writeFile(destinationPath, buf);
    onProgress?.(buf.byteLength, expectedTotal > 0 ? expectedTotal : buf.byteLength);
  }

  /** Xóa file trên Google Drive; bỏ qua nếu ID rỗng hoặc là placeholder `'-'` (đã tự hủy). */
  public async deleteRemoteFile(driveFileId: string): Promise<void> {
    if (!driveFileId || driveFileId === '-') return;
    const token = await this.oauthService.getValidAccessToken();
    await fetch(`${DRIVE_FILES_API}/${driveFileId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  /**
   * Upload dữ liệu dạng `multipart/related` (gồm JSON metadata + nội dung file) lên Drive API.
   * Khi có callback `onProgress` và dữ liệu > 0 byte, dữ liệu được đẩy qua `ReadableStream` từng chunk 64KB
   * để báo tiến độ upload theo thời gian thực.
   */
  private async uploadMultipartBuffer(
    token: string,
    fileName: string,
    mimeType: string,
    data: Buffer,
    parentFolderId: string,
    existingFileId?: string,
    onProgress?: TransferProgressCallback,
  ): Promise<string> {
    const boundary = `foldersync_boundary_${Date.now()}`;
    const metadata: Record<string, unknown> = existingFileId
      ? { name: fileName }
      : { name: fileName, parents: [parentFolderId] };

    const preamble = Buffer.from(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(
        metadata,
      )}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
      'utf-8',
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--`, 'utf-8');
    const multipartBody = Buffer.concat([preamble, data, epilogue]);

    const url = existingFileId
      ? `${DRIVE_UPLOAD_API}/${existingFileId}?uploadType=multipart&fields=id`
      : `${DRIVE_UPLOAD_API}?uploadType=multipart&fields=id`;

    const method = existingFileId ? 'PATCH' : 'POST';

    const useStreamingProgress = Boolean(onProgress && data.byteLength > 0);
    let bodyPayload: RequestInit['body'] = multipartBody;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    };

    if (useStreamingProgress && onProgress) {
      onProgress(0, data.byteLength);
      headers['Content-Length'] = String(multipartBody.byteLength);
      // Cắt body thành từng chunk 64KB qua ReadableStream để đo được lượng byte thực tế đã đẩy đi;
      // cần kèm `Content-Length` và `duplex: 'half'` theo chuẩn Fetch API khi body là stream.
      const chunkSize = 64 * 1024;
      let offset = 0;
      bodyPayload = new ReadableStream<Uint8Array>({
        pull: (controller) => {
          if (offset >= multipartBody.byteLength) {
            controller.close();
            return;
          }
          const end = Math.min(offset + chunkSize, multipartBody.byteLength);
          controller.enqueue(multipartBody.subarray(offset, end));
          offset = end;
          // Trừ phần preamble metadata để số byte báo về phản ánh đúng tiến độ nội dung file.
          const fileLoaded = Math.max(0, Math.min(data.byteLength, offset - preamble.byteLength));
          onProgress(fileLoaded, data.byteLength);
        },
      });
    } else {
      onProgress?.(0, data.byteLength);
    }

    const requestInit: RequestInit & { duplex?: 'half' } = {
      method,
      headers,
      body: bodyPayload,
      ...(useStreamingProgress ? { duplex: 'half' } : {}),
    };

    const res = await fetch(url, requestInit);

    if (!res.ok) {
      const errText = await res.text();
      if (isCloudQuotaExceededError(errText)) {
        throw new Error(
          'Google Drive đã đầy dung lượng (storageQuotaExceeded). Hãy dọn bớt Google Drive, kiểm tra xem có thiết bị nào đang đầy bộ nhớ/offline làm kẹt tự dọn relay không, hoặc chuyển tạm sang chế độ Chỉ mạng LAN.',
        );
      }
      throw new Error(`Lỗi tải dữ liệu lên Google Drive: ${errText}`);
    }

    onProgress?.(data.byteLength, data.byteLength);
    const result = (await res.json()) as { id: string };
    return result.id;
  }
}
