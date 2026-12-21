/**
 * Quản lý cấu hình bền vững cho ứng dụng Android:
 * lưu trạng thái vùng đồng bộ, baseline hash, xác thực Google OAuth2 (qua PC Bridge hoặc độc lập 4G/5G),
 * và cấu hình Telegram Bot.
 */
import * as Crypto from 'expo-crypto';
import * as WebBrowser from 'expo-web-browser';
import { Linking } from 'react-native';
import appConfigJson from '../../app.json';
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
  uint8ArrayToBase64,
  writeRawMobileConfigJson,
} from './platform-fs';

try {
  WebBrowser.maybeCompleteAuthSession();
} catch {
  // Bỏ qua trong môi trường test/headless không hỗ trợ WebBrowser
}

export const ANDROID_OAUTH_REDIRECT_URI = 'com.foldersync.app:/oauth2redirect';

function getConfiguredAndroidGoogleClientId(): string {
  const extra = (appConfigJson as { expo?: { extra?: { googleAndroidClientId?: string } } })?.expo
    ?.extra;
  const fromExtra = extra?.googleAndroidClientId?.trim() ?? '';
  const fromEnv = (process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID ?? '').trim();
  return fromExtra || fromEnv;
}

function toBase64Url(base64: string): string {
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = toBase64Url(uint8ArrayToBase64(Crypto.getRandomBytes(32)));
  const digestB64 = await Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    verifier,
    { encoding: Crypto.CryptoEncoding.BASE64 },
  );
  return { verifier, challenge: toBase64Url(digestB64) };
}

export interface MobileBackgroundSyncConfig {
  enabled: boolean;
  intervalMinutes: number;
  lastRunAt: string | null;
  lastStatus: 'IDLE' | 'SUCCESS' | 'SKIPPED' | 'ERROR';
  lastMessage?: string | null;
}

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
  backgroundSync: MobileBackgroundSyncConfig;
}

const DEFAULT_CLIENT_ID = process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID ?? '';
const DEFAULT_CLIENT_SECRET = process.env.EXPO_PUBLIC_GOOGLE_CLIENT_SECRET ?? '';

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
    backgroundSync: {
      enabled: false,
      intervalMinutes: 15,
      lastRunAt: null,
      lastStatus: 'IDLE',
      lastMessage: null,
    },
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
      backgroundSync: {
        ...defaults.backgroundSync,
        ...(parsed.backgroundSync ?? {}),
        intervalMinutes: Math.max(
          15,
          Number(parsed.backgroundSync?.intervalMinutes ?? defaults.backgroundSync.intervalMinutes) || 15,
        ),
      },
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

  const configuredAndroidId = getConfiguredAndroidGoogleClientId();
  const effectiveClientId = clientId || configuredAndroidId || DEFAULT_CLIENT_ID;
  const effectiveClientSecret =
    effectiveClientId && effectiveClientId === configuredAndroidId
      ? ''
      : clientSecret || DEFAULT_CLIENT_SECRET;

  const tokenParams: Record<string, string> = {
    client_id: effectiveClientId,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  };
  if (effectiveClientSecret) {
    tokenParams.client_secret = effectiveClientSecret;
  }

  const data = await requestGoogleOAuthToken(tokenParams);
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
  const trimmedBridgeUrl = bridgeUrlInput.trim();
  if (!trimmedBridgeUrl) {
    throw new Error('Vui lòng nhập địa chỉ IP của PC (ví dụ: http://192.168.1.x:8384).');
  }
  const baseUrl = trimmedBridgeUrl.replace(/\/+$/, '');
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

/** Đăng nhập Google 1-chạm chuẩn Android Native (Chrome Custom Tabs + PKCE, không cần Client Secret). */
export async function signInWithGoogleOneTap(
  _currentState: MobileAppState,
): Promise<MobileAppState | null> {
  const androidClientId = getConfiguredAndroidGoogleClientId();
  if (!androidClientId) {
    throw new Error(
      'Chưa cấu hình Google Android Client ID trong app.json (extra.googleAndroidClientId). Hãy tạo Android OAuth Client ID trên Google Cloud Console hoặc dùng nhận khóa từ PC.',
    );
  }

  const { verifier, challenge } = await createPkcePair();
  const params = new URLSearchParams({
    client_id: androidClientId,
    redirect_uri: ANDROID_OAUTH_REDIRECT_URI,
    response_type: 'code',
    scope: 'openid email profile https://www.googleapis.com/auth/drive.file',
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;

  let capturedRedirectUrl: string | null = null;
  let resolveLateRedirect: ((url: string) => void) | null = null;
  const linkingSub = Linking.addEventListener('url', ({ url }) => {
    if (url.startsWith(ANDROID_OAUTH_REDIRECT_URI)) {
      capturedRedirectUrl = url;
      resolveLateRedirect?.(url);
    }
  });

  let callbackUrl: string | null = null;
  try {
    const result = await WebBrowser.openAuthSessionAsync(authUrl, ANDROID_OAUTH_REDIRECT_URI);
    if (result.type === 'success' && result.url) {
      callbackUrl = result.url;
    } else if (capturedRedirectUrl) {
      callbackUrl = capturedRedirectUrl;
    } else if (result.type === 'dismiss') {
      // Trên một số ROM Android, AppState 'active' có thể kích hoạt trước Linking 'url' vài chục ms
      callbackUrl = await new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
          resolveLateRedirect = null;
          resolve(capturedRedirectUrl);
        }, 600);
        resolveLateRedirect = (url) => {
          clearTimeout(timer);
          resolveLateRedirect = null;
          resolve(url);
        };
      });
    }
  } finally {
    linkingSub.remove();
  }

  if (!callbackUrl) {
    return null;
  }

  const errMatch = callbackUrl.match(/[?&]error=([^&#]+)/);
  if (errMatch?.[1]) {
    throw new Error(`Google từ chối đăng nhập: ${decodeURIComponent(errMatch[1])}`);
  }

  const codeMatch = callbackUrl.match(/[?&]code=([^&#]+)/);
  const code = codeMatch?.[1] ? decodeURIComponent(codeMatch[1]) : '';
  if (!code) {
    throw new Error('Google không trả về mã xác thực.');
  }

  const tokenData = await requestGoogleOAuthToken({
    code,
    client_id: androidClientId,
    code_verifier: verifier,
    redirect_uri: ANDROID_OAUTH_REDIRECT_URI,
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

  return patchMobileConfig((latest) => {
    const emailChanged = Boolean(latest.googleAuth.email && email && latest.googleAuth.email !== email);
    return {
      ...latest,
      googleAuth: {
        ...latest.googleAuth,
        clientId: androidClientId,
        clientSecret: '',
        email,
        accessToken: tokenData.access_token,
        refreshToken:
          tokenData.refresh_token || (emailChanged ? null : latest.googleAuth.refreshToken),
        expiryDate: Date.now() + (tokenData.expires_in - 60) * 1000,
        driveRootFolderId: emailChanged ? null : latest.googleAuth.driveRootFolderId,
        listFileDriveId: emailChanged ? null : latest.googleAuth.listFileDriveId,
      },
    };
  });
}
