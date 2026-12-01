/**
 * Định nghĩa toàn bộ kiểu dữ liệu (domain types & DTO) dùng chung giữa
 * `@foldersync/desktop-agent`, `@foldersync/web-ui` và `@foldersync/mobile-app`.
 */

/** Chế độ chuyển thư mục đồng bộ: chỉ trỏ sang thư mục mới hoặc sao chép dữ liệu cũ sang */
export type SwitchFolderMode = 'POINT_ONLY' | 'COPY_EXISTING';

/** Chiến lược xử lý dữ liệu sẵn có khi chuyển sang thư mục không rỗng */
export type ExistingDataStrategy = 'MERGE_ALL' | 'ISOLATE_BACKUP' | 'CREATE_SUBFOLDER';

/** Trạng thái đồng bộ của một file trong bảng chỉ mục `list-file.md` */
export type FileSyncStatus = 'ACTIVE' | 'DELETED';

/** Bản ghi thông tin một file trong bảng chỉ mục đồng bộ */
export interface FileIndexEntry {
  /** Đường dẫn tương đối bên trong thư mục đồng bộ (chuẩn hóa dấu /) */
  relativePath: string;
  /** Mã băm SHA-256 nội dung file (hoặc '-' nếu status === 'DELETED') */
  sha256: string;
  /** Dung lượng file tính theo byte */
  size: number;
  /** Thời gian chỉnh sửa cuối cùng (ISO 8601) */
  modifiedAt: string;
  /** Trạng thái tồn tại hoặc đã xóa (Tombstone) */
  status: FileSyncStatus;
  /** Tên thiết bị cập nhật cuối cùng */
  updatedBy: string;
  /** ID của file trên Google Drive để tải trực tiếp (hoặc '-' nếu đã tự hủy sau khi đồng bộ xong) */
  driveFileId: string;
  /** Danh sách các thiết bị đã có bản sao mã SHA-256 này trên ổ cứng nội bộ */
  syncedDevices?: string[];
  /** Cờ báo có thiết bị mới/thiếu file yêu cầu máy đang giữ file đẩy tạm lại lên trạm trung chuyển */
  requestUpload?: boolean;
}

export interface ListFileDocument {
  /** Thời điểm cập nhật bảng chỉ mục lần cuối (ISO 8601) */
  lastUpdatedAt: string;
  /** Tên thiết bị thực hiện cập nhật lần cuối */
  updatedByDevice: string;
  /** Số thứ tự phiên bản của list-file.md */
  revision: number;
  /** Danh sách các thiết bị đã tham gia đồng bộ trong nhóm */
  knownDevices?: string[];
  /** Danh sách các bản ghi file */
  entries: FileIndexEntry[];
}

/** Thông tin cấu hình & token xác thực Google OAuth2 / Google Drive */
export interface GoogleAuthInfo {
  clientId: string | null;
  clientSecret: string | null;
  email: string | null;
  displayName: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  expiryDate: number | null;
  driveRootFolderId: string | null;
  listFileDriveId: string | null;
}

/** Cấu hình kết nối Telegram Bot dùng để thông báo trạng thái đồng bộ */
export interface TelegramBotConfig {
  enabled: boolean;
  /** Đánh dấu người dùng chủ động tạm tắt để không tự bật lại khi nạp config cũ */
  pausedByUser?: boolean;
  botToken: string;
  botUsername?: string | null;
  chatId: string;
  chatTitle?: string | null;
  lastUpdateId: number;
}

/** Thông tin một cuộc trò chuyện/nhóm Telegram phát hiện được khi ghép nối */
export interface TelegramChatCandidate {
  chatId: string;
  title: string;
  type: string;
  username?: string;
}

/** Phiên ghép nối Telegram 1-chạm qua deep-link */
export interface TelegramPairingSession {
  pairCode: string;
  botUsername: string;
  deepLinkUrl: string;
  groupInviteUrl: string;
}

/**
 * Thông tin một Vùng Đồng Bộ (Sync Zone) lưu trên Google Drive (zones-registry.json)
 */
export interface SyncZoneMetadata {
  zoneId: string;
  zoneName: string;
  description?: string;
  /** ID thư mục riêng của Vùng này trên Google Drive */
  driveFolderId: string;
  /** ID file list-file.md riêng của Vùng này trên Google Drive */
  listFileDriveId: string | null;
  createdAt: string;
  createdBy: string;
  /** Danh sách tên các thiết bị đang tham gia (joined) vào Vùng đồng bộ này */
  memberDevices: string[];
  /** Danh sách thiết bị đã đồng ý bỏ phiếu xóa vùng (cần >= 2/3 memberDevices) */
  deleteVotes?: string[];
}

/** Kết quả tính toán điều kiện đủ phiếu (quorum >= 2/3) để xóa một Vùng Đồng Bộ */
export interface ZoneDeleteQuorumInfo {
  memberCount: number;
  validVotes: string[];
  voteCount: number;
  requiredVotes: number;
  reached: boolean;
}

/** Chế độ ưu tiên kênh truyền tải file: tự động (ưu tiên LAN), chỉ LAN, hoặc chỉ Google Drive */
export type TransferModePreference = 'AUTO' | 'LAN_ONLY' | 'CLOUD_ONLY';

/** Kênh truyền tải thực tế đang hoạt động hoặc vừa dùng */
export type ActiveTransferTransport = 'LAN' | 'CLOUD' | 'MIXED' | 'IDLE';

/** Thông tin địa chỉ mạng LAN của một thiết bị được công bố trong `zones-registry.json` */
export interface LanPeerInfo {
  deviceName: string;
  endpoints: string[];
  zoneIds: string[];
  updatedAt: string;
}

/** Thông tin một thiết bị cùng mạng LAN phản hồi probe thành công kèm độ trễ */
export interface ReachableLanPeer {
  deviceName: string;
  endpoint: string;
  latencyMs: number;
  zoneIds: string[];
}

/** Trạng thái thời gian thực của kênh truyền tải (LAN / Google Drive) */
export interface TransferRuntimeStatus {
  preferredMode: TransferModePreference;
  activeTransport: ActiveTransferTransport;
  localEndpoints: string[];
  reachablePeers: ReachableLanPeer[];
  lastCheckedAt: string | null;
  lastMessage?: string | null;
}

/** Tài liệu danh bạ các Vùng Đồng Bộ (`zones-registry.json`) lưu trên Google Drive */
export interface ZonesRegistryDocument {
  updatedAt: string;
  /** Khóa bí mật dùng chung để xác thực các yêu cầu truyền file trực tiếp trong mạng LAN */
  lanAuthSecret?: string;
  /** Danh sách địa chỉ LAN gần nhất của các thiết bị cùng tài khoản */
  lanPeers?: LanPeerInfo[];
  zones: SyncZoneMetadata[];
}

/**
 * Trạng thái liên kết Vùng Đồng Bộ trên từng thiết bị cụ thể (PC hoặc Android)
 */
export interface LocalZoneBinding {
  zoneId: string;
  zoneName: string;
  description?: string;
  /** Thiết bị hiện tại có đang bật tham gia đồng bộ Vùng này hay không */
  joined: boolean;
  /** Đường dẫn thư mục cục bộ trên PC hoặc SAF Directory URI trên Android */
  localFolderPath: string | null;
  driveFolderId: string | null;
  listFileDriveId: string | null;
  lastSyncedRevision: number;
  lastSyncedAt: string | null;
  memberDevices: string[];
  /** Danh sách thiết bị đang đồng ý xóa vùng (từ zones-registry.json) */
  deleteVotes?: string[];
}

/** Cấu hình đầy đủ của ứng dụng lưu trên ổ cứng thiết bị (bao gồm token bí mật) */
export interface AppConfig {
  deviceId: string;
  deviceName: string;
  /** Đường dẫn thư mục đồng bộ đang chọn (tương ứng với Vùng đang active) */
  syncFolderPath: string | null;
  lastSyncedRevision: number;
  /** ID của Vùng đồng bộ đang được chọn hiển thị/active trên thiết bị */
  activeZoneId?: string | null;
  /** Danh sách các Vùng đồng bộ mà thiết bị biết hoặc đang tham gia */
  zones?: LocalZoneBinding[];
  /** Tùy chọn kênh truyền tải (Tự động ưu tiên LAN / Chỉ LAN / Chỉ Google Drive) */
  transferMode?: TransferModePreference;
  /** Khóa bí mật xác thực truyền file trực tiếp qua mạng LAN (ẩn khỏi PublicAppConfig) */
  lanAuthSecret?: string | null;
  googleAuth: GoogleAuthInfo;
  telegramBot: TelegramBotConfig;
}

/** Cấu hình công khai an toàn để gửi ra Web UI / Mobile UI (đã ẩn token/secret) */
export interface PublicAppConfig extends Omit<
  AppConfig,
  'googleAuth' | 'telegramBot' | 'lanAuthSecret'
> {
  isFirstRun: boolean;
  transferMode: TransferModePreference;
  googleAuth: {
    isConnected: boolean;
    hasClientCredentials: boolean;
    clientId: string | null;
    email: string | null;
    displayName: string | null;
    driveRootFolderId: string | null;
  };
  telegramBot: {
    enabled: boolean;
    hasToken: boolean;
    botUsername?: string | null;
    chatId: string;
    chatTitle?: string | null;
  };
}

/** Thông tin một thư mục con khi duyệt hệ thống tệp */
export interface DirectoryEntry {
  name: string;
  path: string;
}

/** Kết quả duyệt thư mục trả về cho giao diện chọn thư mục đồng bộ */
export interface DirectoryBrowseResult {
  currentPath: string;
  parentPath: string | null;
  roots: string[];
  directories: DirectoryEntry[];
  /** Số lượng file dữ liệu đang có sẵn trong thư mục currentPath */
  existingFilesCount?: number;
}

/** Yêu cầu chuyển thư mục đồng bộ */
export interface SwitchFolderRequest {
  newPath: string;
  mode: SwitchFolderMode;
  existingDataStrategy?: ExistingDataStrategy;
}

/** Kết quả sau khi chuyển thư mục đồng bộ thành công */
export interface SwitchFolderResult {
  previousPath: string | null;
  newPath: string;
  mode: SwitchFolderMode;
  copiedFilesCount: number;
  existingDataStrategy?: ExistingDataStrategy;
  isolatedFilesCount?: number;
  isolatedBackupPath?: string | null;
}

/** Cặp xung đột khi cả cục bộ và từ xa đều sửa cùng một file độc lập */
export interface ConflictPair {
  relativePath: string;
  localEntry: FileIndexEntry;
  remoteEntry: FileIndexEntry;
  /** Bản có modifiedAt mới hơn được giữ làm file chính */
  winner: 'LOCAL' | 'REMOTE';
}

/** Kết quả đối chiếu giữa bảng chỉ mục cục bộ và từ xa */
export interface ListFileDiffResult {
  toDownload: FileIndexEntry[];
  toUpload: FileIndexEntry[];
  toDeleteLocally: FileIndexEntry[];
  toMarkDeletedRemotely: FileIndexEntry[];
  conflicts: ConflictPair[];
}

/** Mức độ nghiêm trọng của nhật ký đồng bộ */
export type SyncLogLevel = 'INFO' | 'SUCCESS' | 'WARN' | 'ERROR';

/** Một dòng nhật ký hoạt động đồng bộ */
export interface SyncLogEntry {
  id: string;
  timestamp: string;
  level: SyncLogLevel;
  action: string;
  message: string;
}

/** Tóm tắt kết quả sau một chu kỳ đồng bộ */
export interface SyncRunSummary {
  reason: string;
  uploadedCount: number;
  downloadedCount: number;
  deletedLocallyCount: number;
  markedDeletedRemotelyCount: number;
  conflictsCount: number;
  revision: number;
  completedAt: string;
  /** Số file được truyền trực tiếp qua mạng LAN trong chu kỳ này */
  lanFilesCount?: number;
  /** Số file được truyền qua Google Drive trong chu kỳ này */
  cloudFilesCount?: number;
  /** Kênh truyền tải thực tế đã dùng trong chu kỳ này */
  transportUsed?: ActiveTransferTransport;
}

/** Các giai đoạn của một chu kỳ đồng bộ */
export type SyncProgressPhase =
  | 'IDLE'
  | 'SCANNING'
  | 'PREPARING'
  | 'UPLOADING'
  | 'DOWNLOADING'
  | 'DELETING'
  | 'FINALIZING';

/** Trạng thái tiến độ chi tiết (theo file và theo byte) phát qua WebSocket */
export interface SyncProgress {
  phase: SyncProgressPhase;
  current: number;
  total: number;
  currentPath?: string | null;
  message?: string;
  /** 0-100 when total > 0 (khớp overallPercent khi có tác vụ) */
  percent: number;
  /** Tiến độ tổng trên toàn bộ chu kỳ đồng bộ */
  overallCurrent?: number;
  overallTotal?: number;
  overallPercent?: number;
  overallBytesDone?: number;
  overallBytesTotal?: number;
  /** Tiến độ byte chi tiết cho file hiện tại (currentPath) */
  fileBytesDone?: number;
  fileBytesTotal?: number;
  filePercent?: number;
  /** Kênh đang truyền của file hiện tại (LAN nội bộ hoặc Google Drive) */
  transport?: 'LAN' | 'CLOUD';
}

/** Tùy chọn khởi tạo bộ theo dõi tiến độ đồng bộ */
export interface SyncProgressTrackerOptions {
  overallTotal: number;
  overallBytesTotal: number;
  throttleMs?: number;
  onEmit: (progress: SyncProgress) => void;
  now?: () => number;
}

/** Loại cảnh báo an toàn vùng đồng bộ */
export type ZoneSafetyAlertKind = 'MISSING_LOCAL_FOLDER' | 'MASS_DELETE_GUARD' | 'LOW_DISK_SPACE';

/** Hành động người dùng chọn để xử lý cảnh báo an toàn */
export type ZoneSafetyResolutionAction =
  | 'RECREATE_AND_RESTORE'
  | 'REBIND_FOLDER'
  | 'LEAVE_ZONE'
  | 'CONFIRM_REPLACE_DELETE'
  | 'RESTORE_MISSING_KEEP_NEW'
  | 'RETRY_AFTER_FREE_SPACE';

/** Dữ liệu đầu vào cho bộ kiểm tra xóa hàng loạt (Mass Delete Guard) */
export interface MassDeleteGuardInput {
  baselineHashes: Record<string, string>;
  diff: ListFileDiffResult;
  minBaselineForFullWipe?: number;
  minBaselineForRatio?: number;
  ratioThreshold?: number;
}

/** Kết quả đánh giá xóa hàng loạt */
export interface MassDeleteGuardEvaluation {
  triggered: boolean;
  baselineCount: number;
  missingCount: number;
  addedCount: number;
  missingPaths: string[];
  addedPaths: string[];
  ratio: number;
}

/** Cảnh báo an toàn gắn với một Vùng Đồng Bộ đang bị tạm dừng */
export interface ZoneSafetyAlert {
  zoneId: string;
  zoneName: string;
  localFolderPath: string | null;
  kind: ZoneSafetyAlertKind;
  detectedAt: string;
  message: string;
  baselineCount: number;
  missingCount: number;
  addedCount: number;
  sampleMissingPaths: string[];
  sampleAddedPaths: string[];
  /** Dung lượng bộ nhớ trống còn lại trên thiết bị (byte), dùng cho `LOW_DISK_SPACE` */
  availableBytes?: number;
  /** Dung lượng tối thiểu cần có để tiếp tục tải file (byte), dùng cho `LOW_DISK_SPACE` */
  requiredBytes?: number;
  /** Danh sách đường dẫn file đang bị tạm hoãn tải về do thiếu dung lượng */
  blockedPaths?: string[];
}

/** Ảnh chụp trạng thái đồng bộ hiện tại trả về qua API */
export interface SyncStatusSnapshot {
  isSyncing: boolean;
  cloudReady: boolean;
  lastSyncedAt: string | null;
  lastSyncedRevision: number;
  lastError: string | null;
  lastSummary: SyncRunSummary | null;
  progress: SyncProgress | null;
  safetyAlerts?: ZoneSafetyAlert[];
  /** Trạng thái kênh truyền tải (LAN / Google Drive) hiện tại */
  transfer?: TransferRuntimeStatus;
}
