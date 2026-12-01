/**
 * Bộ kiểm tra an toàn đồng bộ (Safety Guard) giúp phát hiện mất thư mục cục bộ
 * hoặc xóa hàng loạt bất thường trước khi lan truyền lệnh xóa sang các thiết bị khác.
 */
import type {
  MassDeleteGuardEvaluation,
  MassDeleteGuardInput,
  ZoneSafetyAlertKind,
} from './types.js';

/** Ngưỡng số file tối thiểu để kích hoạt cảnh báo khi toàn bộ file trong baseline bị xóa sạch */
export const MASS_DELETE_MIN_BASELINE_FULL_WIPE = 3;
/** Ngưỡng số file tối thiểu trong baseline để áp dụng kiểm tra theo tỷ lệ xóa */
export const MASS_DELETE_MIN_BASELINE_RATIO = 5;
/** Tỷ lệ file bị mất trên tổng baseline (80%) để coi là xóa hàng loạt bất thường */
export const MASS_DELETE_RATIO_THRESHOLD = 0.8;
/** Ngưỡng dung lượng đệm an toàn mặc định (100 MiB) cần giữ trống khi tải file mới */
export const DISK_SAFETY_MARGIN_BYTES = 100 * 1024 * 1024;
/** Ngưỡng dung lượng tối thiểu (5 MiB) để còn ghi an toàn các file chỉ mục `list-file.md` */
export const DISK_MIN_METADATA_BYTES = 5 * 1024 * 1024;

/** Định dạng số byte dung lượng bộ nhớ sang chuỗi dễ đọc (B, KB, MB, GB). */
export function formatDiskBytes(bytes?: number | null): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let unitIdx = 0;
  while (val >= 1024 && unitIdx < units.length - 1) {
    val /= 1024;
    unitIdx += 1;
  }
  const formatted = val >= 10 || unitIdx === 0 ? Math.round(val).toString() : val.toFixed(1);
  return `${formatted} ${units[unitIdx]}`;
}

/**
 * Tính dung lượng trống tối thiểu cần có để tải một file kích thước `fileSizeBytes`:
 * mặc định là `fileSizeBytes * multiplier + safetyMarginBytes` (100 MiB đệm an toàn).
 */
export function calculateRequiredDownloadBytes(
  fileSizeBytes: number,
  options?: { safetyMarginBytes?: number; multiplier?: number },
): number {
  const safeSize = Number.isFinite(fileSizeBytes) && fileSizeBytes > 0 ? fileSizeBytes : 0;
  const multiplier = options?.multiplier ?? 1;
  const margin = options?.safetyMarginBytes ?? DISK_SAFETY_MARGIN_BYTES;
  return Math.ceil(safeSize * multiplier) + Math.max(0, margin);
}

/** Nhận diện lỗi hết dung lượng ổ đĩa / bộ nhớ từ Node.js (`ENOSPC`, `EDQUOT`) hoặc Android/Expo. */
export function isDiskSpaceError(err: unknown): boolean {
  if (!err) return false;
  const code =
    typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('enospc') ||
    msg.includes('edquot') ||
    msg.includes('no space left') ||
    msg.includes('insufficient storage') ||
    msg.includes('disk full') ||
    msg.includes('not enough space') ||
    msg.includes('storage full')
  );
}

/** Nhận diện lỗi hết dung lượng Google Drive (`storageQuotaExceeded`). */
export function isCloudQuotaExceededError(errOrText: unknown): boolean {
  if (!errOrText) return false;
  const msg = (errOrText instanceof Error ? errOrText.message : String(errOrText)).toLowerCase();
  return (
    msg.includes('storagequotaexceeded') ||
    msg.includes('quotaexceeded') ||
    msg.includes('drive storage quota has been exceeded')
  );
}

/**
 * Đánh giá xem số lượng file cũ vừa biến mất khỏi máy trong 1 chu kỳ có vượt ngưỡng
 * xóa hàng loạt / xóa sạch thư mục hay không để kịp thời tạm dừng vùng và hỏi người dùng.
 */
export function evaluateMassDeleteGuard(
  input: MassDeleteGuardInput,
): MassDeleteGuardEvaluation {
  const minFullWipe = input.minBaselineForFullWipe ?? MASS_DELETE_MIN_BASELINE_FULL_WIPE;
  const minRatio = input.minBaselineForRatio ?? MASS_DELETE_MIN_BASELINE_RATIO;
  const threshold = input.ratioThreshold ?? MASS_DELETE_RATIO_THRESHOLD;

  const baselineCount = Object.keys(input.baselineHashes ?? {}).length;
  const missingPaths = input.diff.toMarkDeletedRemotely.map((e) => e.relativePath);
  // Chỉ tính các file thực sự mới (chưa từng có trong baseline) để nhận diện tình huống tráo thư mục
  const addedPaths = input.diff.toUpload
    .filter((e) => !input.baselineHashes?.[e.relativePath])
    .map((e) => e.relativePath);

  const missingCount = missingPaths.length;
  const addedCount = addedPaths.length;
  const ratio = baselineCount > 0 ? missingCount / baselineCount : 0;

  // Kích hoạt nếu xóa sạch toàn bộ từ 3 file trở lên, hoặc xóa >= 80% khi có ít nhất 5 file
  const triggered =
    (baselineCount >= minFullWipe && missingCount === baselineCount) ||
    (baselineCount >= minRatio && ratio >= threshold);

  return {
    triggered,
    baselineCount,
    missingCount,
    addedCount,
    missingPaths,
    addedPaths,
    ratio,
  };
}

/**
 * Tạo thông báo cảnh báo an toàn dễ hiểu cho UI PC & Mobile.
 */
export function buildZoneSafetyAlertMessage(
  kind: ZoneSafetyAlertKind,
  zoneName: string,
  baselineCount: number,
  missingCount: number,
  addedCount: number,
  diskInfo?: { availableBytes?: number; requiredBytes?: number; blockedPaths?: string[] },
): string {
  if (kind === 'LOW_DISK_SPACE') {
    const availText = formatDiskBytes(diskInfo?.availableBytes);
    const reqText = formatDiskBytes(diskInfo?.requiredBytes);
    const pendingCount = diskInfo?.blockedPaths?.length ?? 0;
    const pendingPart = pendingCount > 0 ? ` (${pendingCount} file đang chờ tải)` : '';
    return `Bộ nhớ còn trống (${availText}) không đủ để tải file mới về vùng "${zoneName}"${pendingPart} (cần tối thiểu ${reqText}). Hệ thống chỉ tạm dừng chiều tải về trên máy này — các máy khác vẫn đồng bộ bình thường và vùng sẽ tự động tiếp tục ngay khi bạn giải phóng đủ dung lượng.`;
  }
  if (kind === 'MISSING_LOCAL_FOLDER') {
    return `Thư mục đồng bộ của vùng "${zoneName}" không còn tồn tại hoặc mất quyền truy cập. Hệ thống đã tạm dừng vùng này (bảo vệ ${baselineCount} file từng đồng bộ) để tránh tự tạo nhầm thư mục hoặc mất dữ liệu.`;
  }
  const addedPart = addedCount > 0 ? ` và có ${addedCount} file mới vừa thêm vào` : '';
  return `Phát hiện ${missingCount}/${baselineCount} file cũ trong vùng "${zoneName}" vừa bị xóa cục bộ${addedPart}. Vùng đã tạm dừng để tránh xóa nhầm trên các thiết bị khác hoặc trộn lẫn file cũ.`;
}
