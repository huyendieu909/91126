import type {
  SyncProgress,
  SyncProgressPhase,
  SyncProgressTrackerOptions,
} from './types.js';

/**
 * Format dung lượng byte sang chuỗi đọc được (`B`, `KB`, `MB`, `GB`) cho UI tiến độ đồng bộ.
 * Chặn trước giá trị âm hoặc `NaN`/`Infinity` để UI không bao giờ hiển thị chuỗi lỗi.
 */
export function formatSyncBytes(bytes: number): string {
  const safeBytes = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (safeBytes < 1024) {
    return `${Math.round(safeBytes)} B`;
  }
  if (safeBytes < 1024 * 1024) {
    return `${(safeBytes / 1024).toFixed(1)} KB`;
  }
  if (safeBytes < 1024 * 1024 * 1024) {
    return `${(safeBytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(safeBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Trạng thái byte của một tác vụ truyền tải đang chạy dở (`in-flight`).
 * Tách riêng khỏi `completedBytes` để khi nhiều file truyền song song (concurrency = 8),
 * ta luôn cộng đúng tổng byte đang chạy mà không bị cộng trùng khi file hoàn tất.
 */
interface InFlightTransferState {
  loaded: number;
  total: number;
}

/**
 * Bộ theo dõi tiến độ đồng bộ 2 tầng (Dual-Bar Progress) dùng chung cho cả Desktop & Mobile:
 * - Thanh 1 (Tổng): gộp số lượng file & tổng byte xuyên suốt mọi pha (download/upload/delete/conflict).
 * - Thanh 2 (File hiện tại): phần trăm & dung lượng byte đang truyền của tác vụ gần nhất.
 */
export class SyncProgressTracker {
  /** Tổng số tác vụ dự kiến trong cả chu kỳ đồng bộ (cộng dồn mọi pha). */
  private readonly overallTotal: number;
  /** Số tác vụ đã hoàn tất tính tới thời điểm hiện tại. */
  private overallCompleted = 0;
  /** Tổng dung lượng byte dự kiến của toàn chu kỳ (tự nới thêm nếu thực tế lớn hơn ước tính). */
  private overallBytesTotal: number;
  /** Tổng dung lượng byte của các tác vụ ĐÃ hoàn tất hẳn (không còn nằm trong `inFlight`). */
  private completedBytes = 0;
  /** Bảng theo dõi các file đang truyền song song (key tác vụ -> byte đã truyền / tổng byte). */
  private readonly inFlight = new Map<string, InFlightTransferState>();
  /** Mốc thời gian (ms) lần gần nhất đã phát sự kiện ra UI để phục vụ throttle. */
  private lastEmitAt = 0;
  /** Khoảng giãn tối thiểu (ms) giữa 2 lần phát tiến độ liên tục (mặc định 120ms để tránh nghẽn WS/UI). */
  private readonly throttleMs: number;
  /** Callback đẩy snapshot `SyncProgress` ra ngoài (WebSocket trên PC hoặc state trên Mobile). */
  private readonly onEmit: (progress: SyncProgress) => void;
  /** Hàm lấy thời gian hiện tại (cho phép inject clock giả khi viết unit test). */
  private readonly now: () => number;

  constructor(options: SyncProgressTrackerOptions) {
    this.overallTotal = Math.max(0, Math.floor(options.overallTotal));
    this.overallBytesTotal = Math.max(0, Math.floor(options.overallBytesTotal));
    this.throttleMs = options.throttleMs ?? 120;
    this.onEmit = options.onEmit;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Đánh dấu bắt đầu truyền một file (tải về / đẩy lên / xử lý xung đột).
   * Luôn phát snapshot ngay (`forceEmit = true`) để UI hiển thị tên file tức thì.
   */
  public startTransfer(
    key: string,
    phase: SyncProgressPhase,
    relativePath: string,
    expectedBytes: number,
    message: string,
    transport?: 'LAN' | 'CLOUD',
  ): void {
    const safeExpected = Math.max(0, Math.round(expectedBytes));
    const prev = this.inFlight.get(key);
    if (prev) {
      // Nếu gọi lại cùng key (ví dụ pha conflict chuyển từ tải sang đẩy) mà dung lượng mới lớn hơn -> bù thêm vào tổng.
      if (safeExpected > prev.total) {
        this.overallBytesTotal += safeExpected - prev.total;
      }
      this.inFlight.set(key, {
        loaded: prev.loaded,
        total: Math.max(prev.total, safeExpected),
      });
    } else {
      this.inFlight.set(key, { loaded: 0, total: safeExpected });
    }
    this.emitSnapshot(
      phase,
      relativePath,
      message,
      0,
      safeExpected,
      0,
      true,
      transport,
    );
  }

  /**
   * Đặt lại số byte đã truyền của một tác vụ đang chạy về `0` khi phải thử lại sang peer LAN khác
   * hoặc fallback về Google Drive, tránh hiển thị tiến độ sai hoặc cộng trùng dung lượng tổng.
   */
  public resetTransfer(key: string): void {
    const prev = this.inFlight.get(key);
    if (!prev) return;
    this.inFlight.set(key, { loaded: 0, total: prev.total });
  }

  /**
   * Cập nhật số byte đã truyền của một file đang chạy.
   * Áp dụng cơ chế chống giật lùi, tự nới `overallBytesTotal` và throttle theo `throttleMs`.
   */
  public updateTransfer(
    key: string,
    phase: SyncProgressPhase,
    relativePath: string,
    loadedBytes: number,
    totalBytes: number,
    message: string,
    transport?: 'LAN' | 'CLOUD',
  ): void {
    const prev = this.inFlight.get(key) ?? { loaded: 0, total: 0 };
    const normalizedTotal = totalBytes > 0 ? Math.round(totalBytes) : prev.total;
    const effectiveTotal = Math.max(0, normalizedTotal);
    // Nếu HTTP response (Content-Length) hoặc multipart lớn hơn dự kiến ban đầu -> nới tổng chu kỳ cho khớp.
    if (effectiveTotal > prev.total) {
      this.overallBytesTotal += effectiveTotal - prev.total;
    }

    // Chặn giật lùi khi các callback stream/XHR về lệch thứ tự, đồng thời không vượt quá `effectiveTotal`.
    const safeLoadedRaw = Math.max(prev.loaded, Math.max(0, Math.round(loadedBytes)));
    const safeLoaded = effectiveTotal > 0 ? Math.min(effectiveTotal, safeLoadedRaw) : safeLoadedRaw;
    if (safeLoaded > this.overallBytesTotal && effectiveTotal === 0) {
      // Nếu server không trả Content-Length và kích thước ban đầu = 0, mở rộng tổng theo bytes thực đọc.
      this.overallBytesTotal += safeLoaded - prev.loaded;
    }

    this.inFlight.set(key, { loaded: safeLoaded, total: effectiveTotal });

    const currentTime = this.now();
    const isFileDone = effectiveTotal > 0 && safeLoaded >= effectiveTotal;
    // Bỏ qua các gói tin trung gian quá dày để tránh làm lag React/WebSocket; chỉ cho qua nếu đã qua `throttleMs` hoặc file vừa chạm 100%.
    if (this.lastEmitAt > 0 && currentTime - this.lastEmitAt < this.throttleMs && !isFileDone) {
      return;
    }

    const filePercent =
      effectiveTotal > 0 ? Math.min(100, Math.round((safeLoaded / effectiveTotal) * 100)) : 0;
    this.emitSnapshot(
      phase,
      relativePath,
      message,
      safeLoaded,
      effectiveTotal,
      filePercent,
      false,
      transport,
    );
  }

  /**
   * Chốt hoàn tất 1 tác vụ (kể cả tác vụ không truyền byte như xóa file hoặc `@NEED_UPLOAD`).
   * Chuyển toàn bộ byte của tác vụ từ `inFlight` sang `completedBytes` và phát ngay (`forceEmit = true`).
   */
  public completeTask(
    key: string,
    phase: SyncProgressPhase,
    relativePath: string,
    message: string,
    fallbackBytes = 0,
    transport?: 'LAN' | 'CLOUD',
  ): void {
    const prev = this.inFlight.get(key);
    const safeFallback = Math.max(0, Math.round(fallbackBytes));
    const finalTotal = prev ? Math.max(prev.total, prev.loaded, safeFallback) : safeFallback;
    if (prev && finalTotal > prev.total) {
      this.overallBytesTotal += finalTotal - prev.total;
    }
    if (prev) {
      // Gỡ khỏi `inFlight` trước khi cộng vào `completedBytes` để không bị tính đúp.
      this.inFlight.delete(key);
    }

    this.completedBytes += finalTotal;
    if (this.completedBytes > this.overallBytesTotal) {
      this.overallBytesTotal = this.completedBytes;
    }
    this.overallCompleted = Math.min(this.overallTotal, this.overallCompleted + 1);

    this.emitSnapshot(
      phase,
      relativePath,
      message,
      finalTotal,
      finalTotal,
      100,
      true,
      transport,
    );
  }

  /**
   * Chuyển sang pha hoàn tất (`FINALIZING`) sau khi xong toàn bộ truyền tải để cập nhật `list-file.md`.
   * Đặt `currentPath: null` để UI ẩn thanh chi tiết file lẻ và giữ thanh tổng ở 100%.
   */
  public emitFinalizing(message: string): void {
    if (this.overallTotal > 0) {
      const doneBytes = Math.max(this.overallBytesTotal, this.completedBytes);
      this.onEmit({
        phase: 'FINALIZING',
        current: this.overallTotal,
        total: this.overallTotal,
        currentPath: null,
        message,
        percent: 100,
        overallCurrent: this.overallTotal,
        overallTotal: this.overallTotal,
        overallPercent: 100,
        overallBytesDone: doneBytes,
        overallBytesTotal: doneBytes,
      });
      return;
    }

    this.onEmit({
      phase: 'FINALIZING',
      current: 0,
      total: 0,
      currentPath: null,
      message,
      percent: 0,
      overallCurrent: 0,
      overallTotal: 0,
      overallPercent: 0,
      overallBytesDone: 0,
      overallBytesTotal: 0,
    });
  }

  /**
   * Tổng hợp snapshot 2 thanh tiến độ và đẩy qua `onEmit`.
   */
  private emitSnapshot(
    phase: SyncProgressPhase,
    relativePath: string,
    message: string,
    fileBytesDone: number,
    fileBytesTotal: number,
    filePercent: number,
    forceEmit: boolean,
    transport?: 'LAN' | 'CLOUD',
  ): void {
    if (!forceEmit) {
      this.lastEmitAt = this.now();
    } else {
      const t = this.now();
      if (t > 0) {
        this.lastEmitAt = t;
      }
    }

    // Cộng dồn byte đang chạy dở của tất cả các luồng song song trong `inFlight`.
    let inFlightLoaded = 0;
    for (const item of this.inFlight.values()) {
      inFlightLoaded += item.loaded;
    }

    const overallBytesDone =
      this.overallBytesTotal > 0
        ? Math.min(this.overallBytesTotal, this.completedBytes + inFlightLoaded)
        : 0;

    let overallPercent = 0;
    if (this.overallTotal === 0) {
      overallPercent = 0;
    } else if (this.overallCompleted >= this.overallTotal) {
      overallPercent = 100;
    } else if (this.overallBytesTotal > 0) {
      // Giữ trần ở 99% chừng nào vẫn còn tác vụ chưa hoàn tất, tránh báo 100% giả khi còn file 0-byte (như xóa file).
      const raw = Math.round((overallBytesDone / this.overallBytesTotal) * 100);
      overallPercent = Math.min(99, Math.max(0, raw));
    } else {
      overallPercent = Math.min(99, Math.round((this.overallCompleted / this.overallTotal) * 100));
    }

    this.onEmit({
      phase,
      current: this.overallCompleted,
      total: this.overallTotal,
      currentPath: relativePath,
      message,
      // Giữ `percent` khớp `overallPercent` để tương thích ngược với client/log cũ.
      percent: overallPercent,
      overallCurrent: this.overallCompleted,
      overallTotal: this.overallTotal,
      overallPercent,
      overallBytesDone,
      overallBytesTotal: this.overallBytesTotal,
      fileBytesDone,
      fileBytesTotal,
      filePercent,
      ...(transport ? { transport } : {}),
    });
  }
}
