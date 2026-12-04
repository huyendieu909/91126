import { describe, it, expect } from 'vitest';
import {
  DISK_SAFETY_MARGIN_BYTES,
  buildZoneSafetyAlertMessage,
  calculateRequiredDownloadBytes,
  formatDiskBytes,
  isCloudQuotaExceededError,
  isDiskSpaceError,
} from '../src/sync-safety.js';

describe('sync-safety disk & quota helpers', () => {
  it('formats byte counts cleanly', () => {
    expect(formatDiskBytes(0)).toBe('0 B');
    expect(formatDiskBytes(512)).toBe('512 B');
    expect(formatDiskBytes(1024 * 1024 * 50)).toBe('50 MB');
    expect(formatDiskBytes(1.5 * 1024 * 1024 * 1024)).toBe('1.5 GB');
  });

  it('calculates required download bytes for PC (1x) and Mobile (2x)', () => {
    const fileSize = 20 * 1024 * 1024;
    expect(calculateRequiredDownloadBytes(fileSize)).toBe(fileSize + DISK_SAFETY_MARGIN_BYTES);
    expect(calculateRequiredDownloadBytes(fileSize, { multiplier: 2 })).toBe(
      fileSize * 2 + DISK_SAFETY_MARGIN_BYTES,
    );
  });

  it('detects disk space errors by errno code or message', () => {
    const enospc = Object.assign(new Error('write failed'), { code: 'ENOSPC' });
    expect(isDiskSpaceError(enospc)).toBe(true);
    expect(isDiskSpaceError(new Error('ENOSPC: no space left on device'))).toBe(true);
    expect(isDiskSpaceError(new Error('HTTP 507 Insufficient Storage'))).toBe(true);
    expect(isDiskSpaceError(new Error('Network timeout'))).toBe(false);
  });

  it('detects Google Drive storageQuotaExceeded errors', () => {
    expect(
      isCloudQuotaExceededError(
        '{"error":{"errors":[{"reason":"storageQuotaExceeded"}],"message":"The user\'s Drive storage quota has been exceeded."}}',
      ),
    ).toBe(true);
    expect(isCloudQuotaExceededError(new Error('Invalid credentials'))).toBe(false);
  });

  it('builds informative LOW_DISK_SPACE Vietnamese alert message', () => {
    const msg = buildZoneSafetyAlertMessage('LOW_DISK_SPACE', 'Tài liệu', 10, 0, 0, {
      availableBytes: 40 * 1024 * 1024,
      requiredBytes: 120 * 1024 * 1024,
      blockedPaths: ['a.zip', 'b.zip'],
    });
    expect(msg).toContain('40 MB');
    expect(msg).toContain('120 MB');
    expect(msg).toContain('2 file đang chờ tải');
    expect(msg).toContain('tự động tiếp tục');
  });
});
