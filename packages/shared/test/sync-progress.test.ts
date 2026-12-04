import { describe, expect, it } from 'vitest';
import { formatSyncBytes, SyncProgressTracker, type SyncProgress } from '../src/index.js';

describe('formatSyncBytes & SyncProgressTracker (Dual-Bar Progress)', () => {
  it('format dung luong byte sang B / KB / MB / GB chuan xac', () => {
    expect(formatSyncBytes(0)).toBe('0 B');
    expect(formatSyncBytes(512)).toBe('512 B');
    expect(formatSyncBytes(1536)).toBe('1.5 KB');
    expect(formatSyncBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatSyncBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GB');
  });

  it('theo doi tien do tung byte cho 1 file duy nhat (0 -> 50% -> 100%)', () => {
    const events: SyncProgress[] = [];
    let t = 1000;
    const tracker = new SyncProgressTracker({
      overallTotal: 1,
      overallBytesTotal: 1000,
      throttleMs: 100,
      now: () => t,
      onEmit: (p) => events.push(p),
    });

    tracker.startTransfer('up:video.mp4', 'UPLOADING', 'video.mp4', 1000, 'Đang đẩy lên');
    t = 1150;
    tracker.updateTransfer('up:video.mp4', 'UPLOADING', 'video.mp4', 500, 1000, 'Đang đẩy lên');
    t = 1300;
    tracker.completeTask('up:video.mp4', 'UPLOADING', 'video.mp4', 'Đang đẩy lên', 1000);

    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      overallTotal: 1,
      overallCurrent: 0,
      overallPercent: 0,
      fileBytesDone: 0,
      fileBytesTotal: 1000,
      filePercent: 0,
    });
    expect(events[1]).toMatchObject({
      overallTotal: 1,
      overallCurrent: 0,
      overallPercent: 50,
      overallBytesDone: 500,
      fileBytesDone: 500,
      fileBytesTotal: 1000,
      filePercent: 50,
    });
    expect(events[2]).toMatchObject({
      overallTotal: 1,
      overallCurrent: 1,
      overallPercent: 100,
      overallBytesDone: 1000,
      fileBytesDone: 1000,
      fileBytesTotal: 1000,
      filePercent: 100,
    });
  });

  it('giu tien do tong don dieu xuyen suot nhieu pha download + upload + delete', () => {
    const events: SyncProgress[] = [];
    let t = 1000;
    // 2 file download (600B + 400B) + 1 file delete (0B) + 1 file upload (1000B) = 4 tac vu, 2000B
    const tracker = new SyncProgressTracker({
      overallTotal: 4,
      overallBytesTotal: 2000,
      throttleMs: 50,
      now: () => t,
      onEmit: (p) => events.push(p),
    });

    tracker.startTransfer('dl:a.bin', 'DOWNLOADING', 'a.bin', 600, 'Đang tải về');
    tracker.startTransfer('dl:b.bin', 'DOWNLOADING', 'b.bin', 400, 'Đang tải về');

    t += 100;
    tracker.updateTransfer('dl:a.bin', 'DOWNLOADING', 'a.bin', 300, 600, 'Đang tải về');
    t += 100;
    tracker.updateTransfer('dl:b.bin', 'DOWNLOADING', 'b.bin', 200, 400, 'Đang tải về');
    // Ca 2 dang tai -> tong byte da tai = 500/2000 (25%)
    expect(events.at(-1)?.overallBytesDone).toBe(500);
    expect(events.at(-1)?.overallPercent).toBe(25);

    t += 100;
    tracker.completeTask('dl:a.bin', 'DOWNLOADING', 'a.bin', 'Đang tải về', 600);
    tracker.completeTask('dl:b.bin', 'DOWNLOADING', 'b.bin', 'Đang tải về', 400);
    expect(events.at(-1)?.overallCurrent).toBe(2);
    expect(events.at(-1)?.overallPercent).toBe(50);

    // Pha DELETE
    tracker.completeTask('del:c.txt', 'DELETING', 'c.txt', 'Đang dọn file', 0);
    expect(events.at(-1)?.overallCurrent).toBe(3);
    expect(events.at(-1)?.overallPercent).toBe(50);

    // Pha UPLOAD: khong duoc vuot qua 99% khi overallCompleted < 4
    tracker.startTransfer('up:d.bin', 'UPLOADING', 'd.bin', 1000, 'Đang đẩy lên');
    t += 100;
    tracker.updateTransfer('up:d.bin', 'UPLOADING', 'd.bin', 995, 1000, 'Đang đẩy lên');
    expect(events.at(-1)?.overallPercent).toBeLessThanOrEqual(99);

    tracker.completeTask('up:d.bin', 'UPLOADING', 'd.bin', 'Đang đẩy lên', 1000);
    expect(events.at(-1)?.overallCurrent).toBe(4);
    expect(events.at(-1)?.overallPercent).toBe(100);
    expect(events.at(-1)?.overallBytesDone).toBe(2000);

    // Kiem tra overallPercent tang don dieu
    for (let i = 1; i < events.length; i++) {
      expect(events[i].overallPercent ?? 0).toBeGreaterThanOrEqual(events[i - 1].overallPercent ?? 0);
    }
  });

  it('xu ly dung Content-Length lon hon uoc tinh ban dau & throttle cap nhat', () => {
    const events: SyncProgress[] = [];
    let t = 5000;
    const tracker = new SyncProgressTracker({
      overallTotal: 1,
      overallBytesTotal: 100,
      throttleMs: 120,
      now: () => t,
      onEmit: (p) => events.push(p),
    });

    tracker.startTransfer('dl:big.dat', 'DOWNLOADING', 'big.dat', 100, 'Đang tải về');
    // Cap nhat qua nhanh (<120ms) -> bi throttle
    t = 5050;
    tracker.updateTransfer('dl:big.dat', 'DOWNLOADING', 'big.dat', 150, 500, 'Đang tải về');
    expect(events).toHaveLength(1);

    // Qua nguong throttle -> duoc emit voi overallBytesTotal tu dieu chinh len 500
    t = 5200;
    tracker.updateTransfer('dl:big.dat', 'DOWNLOADING', 'big.dat', 250, 500, 'Đang tải về');
    expect(events).toHaveLength(2);
    expect(events[1].overallBytesTotal).toBe(500);
    expect(events[1].overallBytesDone).toBe(250);
    expect(events[1].filePercent).toBe(50);

    // Gia tri loaded giam bat thuong khong duoc lam giat lui thanh tien do
    t = 5400;
    tracker.updateTransfer('dl:big.dat', 'DOWNLOADING', 'big.dat', 100, 500, 'Đang tải về');
    expect(events[2].fileBytesDone).toBe(250);

    tracker.emitFinalizing('Xong');
    expect(events.at(-1)?.phase).toBe('FINALIZING');
    expect(events.at(-1)?.overallPercent).toBe(100);
  });

  it('resetTransfer dua tien do file ve 0 ma khong lam phinh overallBytesTotal khi thu lai peer/fallback', () => {
    const events: SyncProgress[] = [];
    let t = 1000;
    const tracker = new SyncProgressTracker({
      overallTotal: 1,
      overallBytesTotal: 1000,
      throttleMs: 50,
      now: () => t,
      onEmit: (p) => events.push(p),
    });

    tracker.startTransfer('up:video.mp4', 'UPLOADING', 'video.mp4', 1000, 'LAN peer 1', 'LAN');
    t += 100;
    tracker.updateTransfer('up:video.mp4', 'UPLOADING', 'video.mp4', 600, 1000, 'LAN peer 1', 'LAN');
    expect(events.at(-1)?.overallBytesDone).toBe(600);

    // Peer 1 loi -> reset de thu lai qua Cloud
    tracker.resetTransfer('up:video.mp4');
    tracker.startTransfer('up:video.mp4', 'UPLOADING', 'video.mp4', 1000, 'Cloud fallback', 'CLOUD');
    expect(events.at(-1)?.fileBytesDone).toBe(0);
    expect(events.at(-1)?.overallBytesDone).toBe(0);
    expect(events.at(-1)?.overallBytesTotal).toBe(1000);
    expect(events.at(-1)?.transport).toBe('CLOUD');

    tracker.completeTask('up:video.mp4', 'UPLOADING', 'video.mp4', 'Cloud fallback', 1000, 'CLOUD');
    expect(events.at(-1)?.overallPercent).toBe(100);
    expect(events.at(-1)?.overallBytesDone).toBe(1000);
  });
});
