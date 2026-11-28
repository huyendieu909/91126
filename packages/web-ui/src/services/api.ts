/**
 * Lớp giao tiếp HTTP REST API và WebSocket giữa Web UI và desktop-agent.
 * Cung cấp các hàm gọi endpoint cấu hình, duyệt thư mục, đồng bộ, Telegram, vùng đồng bộ (Zones)
 * và kết nối WebSocket tự động nối lại (auto-reconnect) để nhận sự kiện realtime.
 */
import type {
  DirectoryBrowseResult,
  ExistingDataStrategy,
  ListFileDocument,
  LocalZoneBinding,
  PublicAppConfig,
  SwitchFolderMode,
  SwitchFolderResult,
  SyncLogEntry,
  SyncProgress,
  SyncRunSummary,
  SyncStatusSnapshot,
  TelegramChatCandidate,
  TelegramPairingSession,
  TransferModePreference,
  TransferRuntimeStatus,
  ZoneSafetyAlert,
  ZoneSafetyResolutionAction,
} from '@foldersync/shared';

/**
 * Helper gọi `fetch` với header JSON mặc định và ném Error có thông điệp từ server khi HTTP status lỗi.
 */
async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });

  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

/** Phản hồi từ endpoint `/api/index` chứa tài liệu list-file.md và ngữ cảnh vùng hiện tại. */
export interface IndexResponse {
  configured: boolean;
  document: ListFileDocument | null;
  markdown: string;
  zoneId?: string | null;
  zoneName?: string | null;
}

/** Tập hợp các phương thức gọi REST API của desktop-agent. */
export const api = {
  /** Lấy cấu hình công khai hiện tại của agent. */
  getConfig(): Promise<PublicAppConfig> {
    return requestJson<PublicAppConfig>('/api/config');
  },

  /** Cập nhật tên thiết bị, chế độ truyền tải hoặc thông tin xác thực Google / Telegram Bot. */
  updateConfig(payload: {
    deviceName?: string;
    transferMode?: TransferModePreference;
    googleAuth?: {
      clientId?: string | null;
      clientSecret?: string | null;
    };
    telegramBot?: {
      enabled?: boolean;
      botToken?: string;
      chatId?: string;
    };
  }): Promise<PublicAppConfig> {
    return requestJson<PublicAppConfig>('/api/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
  },

  /** Duyệt danh sách thư mục con trên máy host tại `targetPath`. */
  browseDirectories(targetPath?: string): Promise<DirectoryBrowseResult> {
    const q = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
    return requestJson<DirectoryBrowseResult>(`/api/fs/browse${q}`);
  },

  /** Tạo thư mục mới trên máy host theo đường dẫn chỉ định. */
  createDirectory(targetPath: string): Promise<{ path: string }> {
    return requestJson<{ path: string }>('/api/fs/mkdir', {
      method: 'POST',
      body: JSON.stringify({ path: targetPath }),
    });
  },

  /** Chuyển thư mục đồng bộ sang đường dẫn mới kèm chiến lược xử lý dữ liệu cũ. */
  switchFolder(
    newPath: string,
    mode: SwitchFolderMode,
    existingDataStrategy: ExistingDataStrategy = 'MERGE_ALL',
  ): Promise<{ result: SwitchFolderResult; config: PublicAppConfig }> {
    return requestJson<{ result: SwitchFolderResult; config: PublicAppConfig }>(
      '/api/config/switch-folder',
      {
        method: 'POST',
        body: JSON.stringify({ newPath, mode, existingDataStrategy }),
      },
    );
  },

  /** Lấy nội dung chỉ mục `list-file.md` của vùng mặc định hoặc theo `zoneId`. */
  getIndex(zoneId?: string): Promise<IndexResponse> {
    const q = zoneId ? `?zoneId=${encodeURIComponent(zoneId)}` : '';
    return requestJson<IndexResponse>(`/api/index${q}`);
  },

  /** Yêu cầu agent quét lại ổ đĩa và cập nhật `list-file.md` cho vùng tương ứng. */
  rescanIndex(zoneId?: string): Promise<{ document: ListFileDocument; markdown: string }> {
    const q = zoneId ? `?zoneId=${encodeURIComponent(zoneId)}` : '';
    return requestJson<{ document: ListFileDocument; markdown: string }>(`/api/index/rescan${q}`, {
      method: 'POST',
    });
  },

  /** Lấy URL xác thực Google OAuth2 để mở popup đăng nhập. */
  getGoogleAuthUrl(): Promise<{ url: string; redirectUri: string }> {
    return requestJson<{ url: string; redirectUri: string }>('/api/auth/google/url');
  },

  /** Ngắt kết nối tài khoản Google Drive khỏi agent. */
  disconnectGoogle(): Promise<PublicAppConfig> {
    return requestJson<PublicAppConfig>('/api/auth/google/disconnect', {
      method: 'POST',
    });
  },

  /** Lấy trạng thái đồng bộ hiện tại (tiến độ, cờ đang chạy, cảnh báo an toàn). */
  getSyncStatus(): Promise<SyncStatusSnapshot> {
    return requestJson<SyncStatusSnapshot>('/api/sync/status');
  },

  /** Lấy danh sách nhật ký đồng bộ gần nhất. */
  getSyncLogs(): Promise<{ logs: SyncLogEntry[] }> {
    return requestJson<{ logs: SyncLogEntry[] }>('/api/sync/logs');
  },

  /** Kích hoạt một chu kỳ đồng bộ thủ công ngay lập tức. */
  triggerSync(): Promise<{ summary: SyncRunSummary | null; status: SyncStatusSnapshot }> {
    return requestJson<{ summary: SyncRunSummary | null; status: SyncStatusSnapshot }>(
      '/api/sync/trigger',
      { method: 'POST' },
    );
  },

  /** Chủ động dò lại các thiết bị đang mở trong cùng mạng LAN nội bộ. */
  probeLanPeers(): Promise<{ transfer: TransferRuntimeStatus; status: SyncStatusSnapshot }> {
    return requestJson<{ transfer: TransferRuntimeStatus; status: SyncStatusSnapshot }>(
      '/api/transfer/probe',
      { method: 'POST' },
    );
  },

  /** Tạo mã ghép nối 6 số tạm thời (5 phút) để điện thoại nhận cấu hình an toàn qua mạng LAN. */
  createMobilePairCode(): Promise<{ code: string; expiresAt: number }> {
    return requestJson<{ code: string; expiresAt: number }>(
      '/api/auth/mobile-bridge/pair-code',
      { method: 'POST' },
    );
  },

  /** Gửi tin nhắn kiểm tra tới kênh Telegram đã cấu hình. */
  testTelegram(botToken?: string, chatId?: string): Promise<{ ok: boolean }> {
    return requestJson<{ ok: boolean }>('/api/telegram/test', {
      method: 'POST',
      body: JSON.stringify({ botToken, chatId }),
    });
  },

  /** Khởi tạo phiên ghép nối Telegram 1-Chạm (tạo deep link / mã pairing). */
  startTelegramPairing(botToken?: string): Promise<{
    session: TelegramPairingSession;
    config: PublicAppConfig;
  }> {
    return requestJson<{ session: TelegramPairingSession; config: PublicAppConfig }>(
      '/api/telegram/pair/start',
      {
        method: 'POST',
        body: JSON.stringify({ botToken }),
      },
    );
  },

  /** Quét các cuộc trò chuyện/nhóm Telegram gần đây và kiểm tra trạng thái ghép nối. */
  discoverTelegramChats(botToken?: string): Promise<{
    paired: boolean;
    pairedChat?: TelegramChatCandidate;
    chats: TelegramChatCandidate[];
    config: PublicAppConfig;
  }> {
    const q = botToken ? `?botToken=${encodeURIComponent(botToken)}` : '';
    return requestJson<{
      paired: boolean;
      pairedChat?: TelegramChatCandidate;
      chats: TelegramChatCandidate[];
      config: PublicAppConfig;
    }>(`/api/telegram/chats${q}`);
  },

  /** Chọn một chat/nhóm Telegram cụ thể làm kênh nhận thông báo. */
  selectTelegramChat(payload: {
    chatId: string;
    chatTitle?: string;
    botToken?: string;
  }): Promise<PublicAppConfig> {
    return requestJson<PublicAppConfig>('/api/telegram/select-chat', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** Ngắt liên kết kênh thông báo Telegram hiện tại. */
  disconnectTelegram(): Promise<PublicAppConfig> {
    return requestJson<PublicAppConfig>('/api/telegram/disconnect', {
      method: 'POST',
    });
  },

  /** Lấy danh sách các vùng đồng bộ (Multi-Zone) từ local và Google Drive. */
  getZones(): Promise<{
    zones: LocalZoneBinding[];
    activeZoneId?: string | null;
    config: PublicAppConfig;
  }> {
    return requestJson<{
      zones: LocalZoneBinding[];
      activeZoneId?: string | null;
      config: PublicAppConfig;
    }>('/api/zones');
  },

  /** Tạo mới một vùng đồng bộ và gắn với thư mục cục bộ trên máy. */
  createZone(payload: {
    zoneName: string;
    description?: string;
    localFolderPath: string;
    existingDataStrategy?: ExistingDataStrategy;
  }): Promise<{ zone: LocalZoneBinding; config: PublicAppConfig }> {
    return requestJson<{ zone: LocalZoneBinding; config: PublicAppConfig }>(
      '/api/zones/create',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  /** Tham gia vào một vùng đồng bộ đã có trên Cloud với thư mục cục bộ được chọn. */
  joinZone(payload: {
    zoneId: string;
    localFolderPath: string;
    existingDataStrategy?: ExistingDataStrategy;
  }): Promise<{ zone: LocalZoneBinding; config: PublicAppConfig }> {
    return requestJson<{ zone: LocalZoneBinding; config: PublicAppConfig }>('/api/zones/join', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  /** Rời khỏi một vùng đồng bộ (giữ nguyên file trên ổ cứng). */
  leaveZone(zoneId: string): Promise<{ zones: LocalZoneBinding[]; config: PublicAppConfig }> {
    return requestJson<{ zones: LocalZoneBinding[]; config: PublicAppConfig }>(
      '/api/zones/leave',
      {
        method: 'POST',
        body: JSON.stringify({ zoneId }),
      },
    );
  },

  /** Gỡ một hoặc nhiều thiết bị thành viên khỏi vùng và dọn dẹp relay/tombstone liên quan. */
  removeZoneDevices(
    zoneId: string,
    deviceNames: string[],
  ): Promise<{
    zones: LocalZoneBinding[];
    removedDevices: string[];
    purgedRelayCount: number;
    purgedTombstoneCount: number;
    zoneDeleted?: boolean;
    config: PublicAppConfig;
  }> {
    return requestJson<{
      zones: LocalZoneBinding[];
      removedDevices: string[];
      purgedRelayCount: number;
      purgedTombstoneCount: number;
      zoneDeleted?: boolean;
      config: PublicAppConfig;
    }>('/api/zones/remove-devices', {
      method: 'POST',
      body: JSON.stringify({ zoneId, deviceNames }),
    });
  },

  /** Đổi tên hiển thị của một vùng đồng bộ. */
  renameZone(
    zoneId: string,
    zoneName: string,
  ): Promise<{ zone: LocalZoneBinding; config: PublicAppConfig }> {
    return requestJson<{ zone: LocalZoneBinding; config: PublicAppConfig }>('/api/zones/rename', {
      method: 'POST',
      body: JSON.stringify({ zoneId, zoneName }),
    });
  },

  /** Bỏ phiếu hoặc rút phiếu xóa vùng đồng bộ (đạt >= 2/3 thành viên sẽ xóa vùng trên Drive). */
  voteDeleteZone(
    zoneId: string,
    approve = true,
  ): Promise<{
    deleted: boolean;
    zone: LocalZoneBinding | null;
    zones: LocalZoneBinding[];
    quorum: {
      memberCount: number;
      validVotes: string[];
      voteCount: number;
      requiredVotes: number;
      reached: boolean;
    };
    config: PublicAppConfig;
  }> {
    return requestJson<{
      deleted: boolean;
      zone: LocalZoneBinding | null;
      zones: LocalZoneBinding[];
      quorum: {
        memberCount: number;
        validVotes: string[];
        voteCount: number;
        requiredVotes: number;
        reached: boolean;
      };
      config: PublicAppConfig;
    }>('/api/zones/vote-delete', {
      method: 'POST',
      body: JSON.stringify({ zoneId, approve }),
    });
  },

  /** Đặt một vùng đồng bộ làm vùng đang kích hoạt/hiển thị chính trên Dashboard. */
  activateZone(zoneId: string): Promise<{ zone: LocalZoneBinding; config: PublicAppConfig }> {
    return requestJson<{ zone: LocalZoneBinding; config: PublicAppConfig }>(
      '/api/zones/activate',
      {
        method: 'POST',
        body: JSON.stringify({ zoneId }),
      },
    );
  },

  /** Kích hoạt đồng bộ riêng cho một vùng cụ thể. */
  syncZone(zoneId: string): Promise<{
    summary: SyncRunSummary | null;
    status: SyncStatusSnapshot;
    config: PublicAppConfig;
  }> {
    return requestJson<{
      summary: SyncRunSummary | null;
      status: SyncStatusSnapshot;
      config: PublicAppConfig;
    }>('/api/zones/sync', {
      method: 'POST',
      body: JSON.stringify({ zoneId }),
    });
  },

  /** Gửi quyết định của người dùng để xử lý cảnh báo Safety Guard cho một vùng đang tạm dừng. */
  resolveZoneSafety(payload: {
    zoneId: string;
    action: ZoneSafetyResolutionAction;
    newFolderPath?: string;
    existingDataStrategy?: ExistingDataStrategy;
  }): Promise<{
    alertCleared: boolean;
    zones: LocalZoneBinding[];
    summary: SyncRunSummary | null;
    safetyAlerts: ZoneSafetyAlert[];
    status: SyncStatusSnapshot;
    config: PublicAppConfig;
  }> {
    return requestJson<{
      alertCleared: boolean;
      zones: LocalZoneBinding[];
      summary: SyncRunSummary | null;
      safetyAlerts: ZoneSafetyAlert[];
      status: SyncStatusSnapshot;
      config: PublicAppConfig;
    }>('/api/zones/resolve-safety', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
};

/** Cấu trúc thông điệp realtime đẩy từ desktop-agent qua kênh WebSocket `/ws`. */
export interface RealtimeWsMessage {
  type:
    | 'indexUpdated'
    | 'syncStarted'
    | 'syncCompleted'
    | 'syncError'
    | 'syncProgress'
    | 'safetyAlertChanged'
    | 'transferStatusChanged'
    | 'zonesUpdated'
    | 'logAdded'
    | 'telegramPaired';
  payload: unknown;
}

/**
 * Đăng ký lắng nghe sự kiện realtime từ desktop-agent qua WebSocket `/ws`.
 * Tự động kết nối lại sau 2.5 giây nếu mất kết nối tạm thời và trả về hàm cleanup khi unmount.
 */
export function subscribeAgentEvents(onMessage: (msg: RealtimeWsMessage) => void): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let retryTimer: number | null = null;

  const connect = () => {
    if (closed) return;
    // Tự động chọn wss:// hoặc ws:// khớp với giao thức trang hiện tại (hỗ trợ cả dev proxy lẫn agent)
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/ws`;
    ws = new WebSocket(wsUrl);

    ws.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(String(evt.data)) as RealtimeWsMessage;
        onMessage(parsed);
      } catch {
        // Ignore malformed messages
      }
    };

    ws.onclose = () => {
      // Chỉ tự động thử kết nối lại khi caller chưa chủ động hủy đăng ký (unmount)
      if (!closed) {
        retryTimer = window.setTimeout(connect, 2500);
      }
    };
  };

  connect();

  return () => {
    // Đánh dấu closed trước khi đóng socket để onclose không hẹn lịch reconnect nữa
    closed = true;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
    }
    if (ws) {
      ws.close();
    }
  };
}
