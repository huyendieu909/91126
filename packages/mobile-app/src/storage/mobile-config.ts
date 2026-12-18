/**
 * Quản lý cấu hình bền vững cho ứng dụng Android:
 * lưu trạng thái vùng đồng bộ, baseline hash, xác thực Google OAuth2 (qua PC Bridge hoặc độc lập 4G/5G),
 * và cấu hình Telegram Bot.
 */
import {
  DEFAULT_ZONE_ID,
  DEFAULT_ZONE_NAME,
  mergeRemoteZonesIntoLocal,
  type LocalZoneBinding,
  type TransferModePreference,
  type TransferRuntimeStatus,
  type ZoneSafetyAlert,
} from '@foldersync/shared';
import {
  getDefaultDesktopBridgeUrl,
  getDefaultMobileDeviceName,
  readRawMobileConfigJson,
  writeRawMobileConfigJson,
} from './platform-fs';

/** Trạng thái cấu hình & đồng bộ lưu cục bộ của FolderSync Mobile. */
export interface MobileAppState {
  deviceId: string;
  deviceName: string;
  syncDirectoryUri: string | null;
  lastSyncedRevision: number;
  lastSyncedAt: string | null;
  baselineHashes: Record<string, string>;
  activeZoneId: string;
  zones: LocalZoneBinding[];
  zoneBaselines: Record<string, Record<string, string>>;
  safetyAlerts?: Record<string, ZoneSafetyAlert>;
  desktopBridgeUrl: string;
  transferMode: TransferModePreference;
  lanAuthSecret: string | null;
  lastTransferStatus?: TransferRuntimeStatus | null;
  localFileStatCache?: Record<
    string,
    Record<string, { size: number; modifiedAt: string; sha256: string }>
  >;
  googleAuth: {
    clientId: string;
    clientSecret: string;
    accessToken: string | null;
    refreshToken: string | null;
    expiryDate: number | null;
    email: string | null;
    driveRootFolderId: string | null;
    listFileDriveId: string | null;
  };
  telegramBot: {
    enabled: boolean;
    pausedByUser?: boolean;
    botToken: string;
    chatId: string;
  };
}

const DEFAULT_CLIENT_ID = process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID ?? '';
const DEFAULT_CLIENT_SECRET = process.env.EXPO_PUBLIC_GOOGLE_CLIENT_SECRET ?? '';
const DEFAULT_REDIRECT_URI = 'http://localhost:8384/api/auth/google/callback';

function createDefaultState(): MobileAppState {
  return {
    deviceId: `android-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
    deviceName: getDefaultMobileDeviceName(),
    syncDirectoryUri: null,
    lastSyncedRevision: 0,
    lastSyncedAt: null,
    baselineHashes: {},
    activeZoneId: DEFAULT_ZONE_ID,
    zones: [],
    zoneBaselines: {},
    safetyAlerts: {},
    desktopBridgeUrl: getDefaultDesktopBridgeUrl(),
    transferMode: 'AUTO',
    lanAuthSecret: null,
    lastTransferStatus: null,
    localFileStatCache: {},
    googleAuth: {
      clientId: DEFAULT_CLIENT_ID,
      clientSecret: DEFAULT_CLIENT_SECRET,
      accessToken: null,
      refreshToken: null,
      expiryDate: null,
      email: null,
      driveRootFolderId: null,
      listFileDriveId: null,
    },
    telegramBot: { enabled: false, botToken: '', chatId: '' },
  };
}

/** Đọc cấu hình từ bộ nhớ thiết bị, hợp nhất với mặc định và tự migrate cấu hình cũ sang `zones`. */
export async function loadMobileConfig(): Promise<MobileAppState> {
  try {
    const raw = await readRawMobileConfigJson();
    if (!raw) {
      const fresh = createDefaultState();
      await saveMobileConfig(fresh);
      return fresh;
    }
    const parsed = JSON.parse(raw) as Partial<MobileAppState>;
    const defaults = createDefaultState();
    const merged: MobileAppState = {
      ...defaults,
      ...parsed,
      activeZoneId: parsed.activeZoneId || DEFAULT_ZONE_ID,
      zones: Array.isArray(parsed.zones) ? parsed.zones : [],
      zoneBaselines: parsed.zoneBaselines ?? {},
      safetyAlerts: parsed.safetyAlerts ?? {},
      desktopBridgeUrl: parsed.desktopBridgeUrl || defaults.desktopBridgeUrl,
      transferMode:
        parsed.transferMode === 'LAN_ONLY' || parsed.transferMode === 'CLOUD_ONLY'
          ? parsed.transferMode
          : 'AUTO',
      lanAuthSecret: parsed.lanAuthSecret ?? null,
      lastTransferStatus: parsed.lastTransferStatus ?? null,
      localFileStatCache: parsed.localFileStatCache ?? {},
      googleAuth: {
        ...defaults.googleAuth,
        ...(parsed.googleAuth ?? {}),
        clientId: parsed.googleAuth?.clientId || defaults.googleAuth.clientId,
        clientSecret: parsed.googleAuth?.clientSecret || defaults.googleAuth.clientSecret,
      },
      telegramBot: { ...defaults.telegramBot, ...(parsed.telegramBot ?? {}) },
    };
    if (
      merged.telegramBot.botToken &&
      merged.telegramBot.chatId &&
      !merged.telegramBot.enabled &&
      !merged.telegramBot.pausedByUser
    ) {
      merged.telegramBot.enabled = true;
    }
    if (merged.syncDirectoryUri && merged.zones.length === 0) {
      merged.zones.push({
        zoneId: DEFAULT_ZONE_ID,
        zoneName: DEFAULT_ZONE_NAME,
        joined: true,
        localFolderPath: merged.syncDirectoryUri,
        driveFolderId: merged.googleAuth.driveRootFolderId,
        listFileDriveId: merged.googleAuth.listFileDriveId,
        lastSyncedRevision: merged.lastSyncedRevision,
        lastSyncedAt: merged.lastSyncedAt,
        memberDevices: [merged.deviceName],
      });
    }
    return merged;
  } catch {
    return createDefaultState();
  }
}

let configWriteChain: Promise<void> = Promise.resolve();

/** Ghi toàn bộ `MobileAppState` xuống file JSON cục bộ. */
export async function saveMobileConfig(nextState: MobileAppState): Promise<void> {
  await writeRawMobileConfigJson(JSON.stringify(nextState, null, 2));
}

/** Cập nhật từng phần cấu hình tuần tự (đọc mới nhất -> áp dụng patch -> ghi lại) để tránh lost-update. */
export async function patchMobileConfig(
  updater: (latest: MobileAppState) => MobileAppState,
): Promise<MobileAppState> {
  let resultState: MobileAppState | null = null;
  const run = configWriteChain.then(async () => {
    const latest = await loadMobileConfig();
    const next = updater(latest);
    await saveMobileConfig(next);
    resultState = next;
  });
  configWriteChain = run.then(
    () => undefined,
    () => undefined,
  );
  await run;
  return resultState!;
}

/** Gửi yêu cầu tới Google OAuth2 token endpoint (dùng chung cho refresh token và authorization_code). */
async function requestGoogleOAuthToken(params: Record<string, string>): Promise<{
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}> {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  if (!res.ok) {
    throw new Error(`Lỗi xác thực Google OAuth2: ${await res.text()}`);
  }
  return (await res.json()) as { access_token: string; refresh_token?: string; expires_in: number };
}

/** Tự động kiểm tra và gia hạn accessToken trực tiếp với Google bằng refreshToken (chạy được trên 4G/5G). */
export async function getValidMobileAccessToken(
  state: MobileAppState,
): Promise<{ token: string; updatedState: MobileAppState }> {
  const { accessToken, refreshToken, expiryDate, clientId, clientSecret } = state.googleAuth;
  if (accessToken && (!expiryDate || Date.now() < expiryDate)) {
    return { token: accessToken, updatedState: state };
  }
  if (!refreshToken) {
    if (accessToken) return { token: accessToken, updatedState: state };
    throw new Error('Chưa đăng nhập tài khoản Google trên điện thoại.');
  }

  const data = await requestGoogleOAuthToken({
    client_id: clientId || DEFAULT_CLIENT_ID,
    client_secret: clientSecret || DEFAULT_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const nextExpiry = Date.now() + (data.expires_in - 60) * 1000;
  const updatedState = await patchMobileConfig((latest) => ({
    ...latest,
    googleAuth: { ...latest.googleAuth, accessToken: data.access_token, expiryDate: nextExpiry },
  }));
  return { token: data.access_token, updatedState };
}

/** Liên kết 1-chạm: Nhận refreshToken vĩnh viễn + cấu hình Telegram + danh sách vùng từ máy tính PC. */
export async function syncAuthFromDesktopBridge(
  bridgeUrlInput: string,
  _currentState: MobileAppState,
  pairCode?: string,
): Promise<MobileAppState> {
  const baseUrl = (bridgeUrlInput.trim() || 'http://10.10.10.66:8384').replace(/\/+$/, '');
  const cleanCode = pairCode?.trim() || '';
  const url = cleanCode
    ? `${baseUrl}/api/auth/mobile-bridge?code=${encodeURIComponent(cleanCode)}`
    : `${baseUrl}/api/auth/mobile-bridge`;
  const res = await fetch(url);
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(
      errBody?.error || `Không thể kết nối tới PC tại ${baseUrl} (HTTP ${res.status})`,
    );
  }

  const payload = (await res.json()) as {
    lanAuthSecret?: string | null;
    googleAuth: {
      clientId: string | null;
      clientSecret: string | null;
      email: string | null;
      accessToken: string | null;
      refreshToken: string | null;
      expiryDate: number | null;
      driveRootFolderId: string | null;
      listFileDriveId: string | null;
    };
    telegramBot: { enabled: boolean; botToken: string; chatId: string };
    zones?: LocalZoneBinding[];
  };

  if (!payload.googleAuth?.accessToken && !payload.googleAuth?.refreshToken) {
    throw new Error(
      'Máy tính PC chưa đăng nhập Google. Hãy bấm "Đăng nhập bằng Google" trên Web UI của PC trước!',
    );
  }

  return patchMobileConfig((latest) => {
    const remoteMeta = (payload.zones ?? []).map((rz) => ({
      zoneId: rz.zoneId,
      zoneName: rz.zoneName,
      description: rz.description,
      driveFolderId: rz.driveFolderId ?? '',
      listFileDriveId: rz.listFileDriveId,
      createdAt: '',
      createdBy: '',
      memberDevices: rz.memberDevices ?? [],
      deleteVotes: rz.deleteVotes,
    }));
    const mergedZones = mergeRemoteZonesIntoLocal({
      localZones: latest.zones ?? [],
      remoteZones: remoteMeta,
      hasRemoteRegistry: false,
      activeZoneId: latest.activeZoneId,
    }).zones;

    const nextBotToken = payload.telegramBot.botToken || latest.telegramBot.botToken;
    const nextChatId = payload.telegramBot.chatId || latest.telegramBot.chatId;

    return {
      ...latest,
      desktopBridgeUrl: baseUrl,
      lanAuthSecret: payload.lanAuthSecret ?? latest.lanAuthSecret ?? null,
      zones: mergedZones,
      googleAuth: {
        clientId: payload.googleAuth.clientId || latest.googleAuth.clientId,
        clientSecret: payload.googleAuth.clientSecret || latest.googleAuth.clientSecret,
        email: payload.googleAuth.email,
        accessToken: payload.googleAuth.accessToken,
        refreshToken: payload.googleAuth.refreshToken,
        expiryDate: payload.googleAuth.expiryDate,
        driveRootFolderId: payload.googleAuth.driveRootFolderId,
        listFileDriveId: payload.googleAuth.listFileDriveId,
      },
      telegramBot: {
        enabled: Boolean(payload.telegramBot.enabled || (nextBotToken && nextChatId)),
        pausedByUser: false,
        botToken: nextBotToken,
        chatId: nextChatId,
      },
    };
  });
}

/** Tạo đường dẫn đăng nhập Google độc lập (dùng khi điện thoại chạy 4G/5G không chung mạng với PC). */
export function buildStandaloneGoogleAuthUrl(state: MobileAppState): string {
  const params = new URLSearchParams({
    client_id: state.googleAuth.clientId || DEFAULT_CLIENT_ID,
    redirect_uri: DEFAULT_REDIRECT_URI,
    response_type: 'code',
    scope: 'openid email profile https://www.googleapis.com/auth/drive.file',
    access_type: 'offline',
    prompt: 'consent',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/** Đổi mã xác thực (hoặc URL callback chứa ?code=...) lấy refreshToken vĩnh viễn trực tiếp trên 4G/5G. */
export async function exchangeStandaloneGoogleCode(
  rawCodeOrUrl: string,
  currentState: MobileAppState,
): Promise<MobileAppState> {
  let code = rawCodeOrUrl.trim();
  if (!code) {
    throw new Error('Vui lòng dán đường dẫn callback hoặc mã code xác thực.');
  }
  const match = code.includes('code=') ? code.match(/[?&]code=([^&#]+)/) : null;
  if (match?.[1]) code = decodeURIComponent(match[1]);

  const tokenData = await requestGoogleOAuthToken({
    code,
    client_id: currentState.googleAuth.clientId || DEFAULT_CLIENT_ID,
    client_secret: currentState.googleAuth.clientSecret || DEFAULT_CLIENT_SECRET,
    redirect_uri: DEFAULT_REDIRECT_URI,
    grant_type: 'authorization_code',
  });

  let email: string | null = null;
  try {
    const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    if (userRes.ok) {
      email = ((await userRes.json()) as { email?: string }).email ?? null;
    }
  } catch {
    // Ignore profile fetch error
  }

  return patchMobileConfig((latest) => ({
    ...latest,
    googleAuth: {
      ...latest.googleAuth,
      email,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token ?? latest.googleAuth.refreshToken,
      expiryDate: Date.now() + (tokenData.expires_in - 60) * 1000,
    },
  }));
}
