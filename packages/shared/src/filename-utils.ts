/**
 * Các hàm xử lý tên file khi tải lên từ Mobile/Web:
 * - Giữ nguyên tên file gốc của người dùng nếu hợp lệ.
 * - Chỉ thay tên cho các chuỗi số vô nghĩa do Android MediaStore sinh ra (VD: `1000047145.jpg`).
 * - Chỉ gắn thêm hậu tố thời gian `_YYYYMMDD-HHmmss` khi tên file bị trùng trong thư mục đích.
 */

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Định dạng mốc thời gian gọn `YYYYMMDD-HHmmss` theo giờ địa phương để gắn hậu tố khi trùng tên file. */
export function formatCompactTimestamp(date = new Date()): string {
  const yyyy = date.getFullYear();
  const mm = pad2(date.getMonth() + 1);
  const dd = pad2(date.getDate());
  const hh = pad2(date.getHours());
  const mi = pad2(date.getMinutes());
  const ss = pad2(date.getSeconds());
  return `${yyyy}${mm}${dd}-${hh}${mi}${ss}`;
}

/** Kiểm tra xem tên file có phải chuỗi số vô nghĩa của Android MediaStore (7+ chữ số) hay không. */
export function isOpaqueNumericMediaName(fileName: string): boolean {
  const trimmed = fileName.trim();
  return /^\d{7,}(\.[a-z0-9]{1,8})?$/i.test(trimmed);
}

/** Suy ra phần mở rộng chuẩn từ MIME type hoặc loại file chọn tải lên. */
export function inferUploadExtension(
  mimeType?: string | null,
  fallbackKind: 'IMAGE' | 'VIDEO' | 'DOCUMENT' = 'DOCUMENT',
): string {
  if (mimeType) {
    const sub = mimeType.split('/')[1]?.split(';')[0]?.toLowerCase().trim();
    if (sub === 'jpeg') return 'jpg';
    if (sub === 'quicktime') return 'mov';
    if (sub === 'x-matroska') return 'mkv';
    if (sub === 'plain') return 'txt';
    if (sub && /^[a-z0-9]{2,6}$/.test(sub)) return sub;
  }
  if (fallbackKind === 'VIDEO') return 'mp4';
  if (fallbackKind === 'IMAGE') return 'jpg';
  return 'bin';
}

function splitBaseAndExt(fileName: string): { base: string; ext: string } {
  const lastDot = fileName.lastIndexOf('.');
  if (lastDot > 0 && lastDot < fileName.length - 1) {
    return {
      base: fileName.slice(0, lastDot),
      ext: fileName.slice(lastDot), // gồm cả dấu '.'
    };
  }
  return { base: fileName, ext: '' };
}

/**
 * Tạo đường dẫn tương đối an toàn khi tải file lên thư mục đồng bộ:
 * - Giữ nguyên tên gốc nếu có và không phải mã số MediaStore vô nghĩa.
 * - Nếu đường dẫn đích đã tồn tại trong `existingPaths`, giữ nguyên tên gốc và gắn thêm `_YYYYMMDD-HHmmss` (hoặc `_2` nếu trùng trong cùng giây).
 */
export function resolveUniqueUploadPath(params: {
  rawName?: string | null;
  fallbackKind: 'IMAGE' | 'VIDEO' | 'DOCUMENT';
  mimeType?: string | null;
  existingPaths: ReadonlySet<string>;
  subDir?: string;
  now?: Date;
}): string {
  const { rawName, fallbackKind, mimeType, existingPaths, subDir, now = new Date() } = params;
  const stamp = formatCompactTimestamp(now);
  const cleanedRaw = (rawName ?? '').replace(/[\\/]+/g, '_').trim();
  const cleanPrefix = subDir ? subDir.replace(/^\/+|\/+$/g, '') : '';

  let chosenName = cleanedRaw;
  if (!chosenName || isOpaqueNumericMediaName(chosenName)) {
    const rawExt = chosenName.includes('.') ? chosenName.split('.').pop()?.toLowerCase() : '';
    const ext =
      rawExt && /^[a-z0-9]{1,6}$/.test(rawExt)
        ? rawExt
        : inferUploadExtension(mimeType, fallbackKind);
    const kindPrefix =
      fallbackKind === 'VIDEO' ? 'video' : fallbackKind === 'IMAGE' ? 'anh' : 'tai-lieu';
    chosenName = `${kindPrefix}_${stamp}.${ext}`;
  } else if (!chosenName.includes('.')) {
    const ext = inferUploadExtension(mimeType, fallbackKind);
    if (ext !== 'bin') {
      chosenName = `${chosenName}.${ext}`;
    }
  }

  const makeCandidate = (fileName: string) => (cleanPrefix ? `${cleanPrefix}/${fileName}` : fileName);
  const firstCandidate = makeCandidate(chosenName);
  if (!existingPaths.has(firstCandidate)) {
    return firstCandidate;
  }

  const { base, ext } = splitBaseAndExt(chosenName);
  const stampedCandidate = makeCandidate(`${base}_${stamp}${ext}`);
  if (!existingPaths.has(stampedCandidate)) {
    return stampedCandidate;
  }

  let counter = 2;
  while (existingPaths.has(makeCandidate(`${base}_${stamp}_${counter}${ext}`))) {
    counter += 1;
  }
  return makeCandidate(`${base}_${stamp}_${counter}${ext}`);
}
