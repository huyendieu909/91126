import { describe, expect, it } from 'vitest';
import {
  formatCompactTimestamp,
  isOpaqueNumericMediaName,
  resolveUniqueUploadPath,
} from '../src/index.js';

describe('filename-utils (giữ nguyên tên file gốc & gắn hậu tố thời gian khi trùng)', () => {
  it('nhận diện đúng chuỗi số MediaStore vô nghĩa và format timestamp gọn', () => {
    expect(isOpaqueNumericMediaName('1000047145.jpg')).toBe(true);
    expect(isOpaqueNumericMediaName('1000009874.mp4')).toBe(true);
    expect(isOpaqueNumericMediaName('522.jpg')).toBe(false);
    expect(isOpaqueNumericMediaName('IMG_20261127.jpg')).toBe(false);

    const d = new Date(2026, 10, 27, 9, 5, 3);
    expect(formatCompactTimestamp(d)).toBe('20261127-090503');
  });

  it('giữ nguyên 100% tên file gốc khi chưa trùng, và chỉ gắn thời gian phía sau khi bị trùng', () => {
    const fixedNow = new Date(2026, 10, 27, 10, 30, 45);
    const existing = new Set(['docs/Bao_cao.pdf', 'anh_dep.jpg']);

    expect(
      resolveUniqueUploadPath({
        rawName: 'Ke_hoach_2026.xlsx',
        fallbackKind: 'DOCUMENT',
        existingPaths: existing,
        subDir: 'docs',
        now: fixedNow,
      }),
    ).toBe('docs/Ke_hoach_2026.xlsx');

    // Trùng tên trong thư mục -> giữ nguyên tên gốc và thêm hậu tố thời gian
    expect(
      resolveUniqueUploadPath({
        rawName: 'Bao_cao.pdf',
        fallbackKind: 'DOCUMENT',
        existingPaths: existing,
        subDir: 'docs',
        now: fixedNow,
      }),
    ).toBe('docs/Bao_cao_20261127-103045.pdf');

    // Nếu trùng luôn trong cùng 1 giây -> thêm _2
    existing.add('anh_dep_20261127-103045.jpg');
    expect(
      resolveUniqueUploadPath({
        rawName: 'anh_dep.jpg',
        fallbackKind: 'IMAGE',
        existingPaths: existing,
        now: fixedNow,
      }),
    ).toBe('anh_dep_20261127-103045_2.jpg');
  });

  it('đổi tên chuỗi số MediaStore vô nghĩa thành tên dễ đọc kèm thời gian', () => {
    const fixedNow = new Date(2026, 10, 27, 10, 30, 45);
    expect(
      resolveUniqueUploadPath({
        rawName: '1000047145.jpg',
        fallbackKind: 'IMAGE',
        mimeType: 'image/jpeg',
        existingPaths: new Set(),
        now: fixedNow,
      }),
    ).toBe('anh_20261127-103045.jpg');
  });
});
