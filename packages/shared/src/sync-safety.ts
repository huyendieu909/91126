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
): string {
  if (kind === 'MISSING_LOCAL_FOLDER') {
    return `Thư mục đồng bộ của vùng "${zoneName}" không còn tồn tại hoặc mất quyền truy cập. Hệ thống đã tạm dừng vùng này (bảo vệ ${baselineCount} file từng đồng bộ) để tránh tự tạo nhầm thư mục hoặc mất dữ liệu.`;
  }
  const addedPart = addedCount > 0 ? ` và có ${addedCount} file mới vừa thêm vào` : '';
  return `Phát hiện ${missingCount}/${baselineCount} file cũ trong vùng "${zoneName}" vừa bị xóa cục bộ${addedPart}. Vùng đã tạm dừng để tránh xóa nhầm trên các thiết bị khác hoặc trộn lẫn file cũ.`;
}
