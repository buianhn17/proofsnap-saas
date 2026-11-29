// Sprint 5 — ghép file hậu kỳ (editor xuất từ Lightroom/Photoshop) với đúng ảnh gốc trong album.
//
// 1) Theo tên: tên xuất thường là tên gốc + hậu tố ("IMG_0001-Edit", "IMG_0001_final",
//    "IMG_0001-2" bản virtual copy, "IMG_0001 copy"). Lần lượt bỏ hậu tố cuối rồi tra tên lưu
//    trữ (duy nhất, có thể là "IMG_0001 (2)") trước, tên gốc sau.
// 2) Tên gốc trùng ở nhiều ảnh (2 máy ảnh cùng đánh số IMG_0001) -> dùng giờ chụp EXIF để chọn.
// 3) Không khớp tên (editor đổi tên file) -> giờ chụp EXIF (Lightroom giữ DateTimeOriginal khi
//    xuất) trùng tới từng giây với đúng 1 ảnh.
// Còn mơ hồ / không khớp -> PTG/editor chọn tay. Thuần dữ liệu — không DOM.

export interface MatchablePhoto {
  id: string;
  original_base_filename: string;
  stored_base_filename?: string | null;
  /** ISO — giờ chụp gốc của máy (cùng cách parse giờ địa phương như file sửa). */
  exif_captured_at?: string | null;
}

export interface EditedFileInfo {
  name: string;
  /** DateTimeOriginal của file đã sửa (ms epoch), null nếu không có EXIF. */
  capturedAtMs: number | null;
}

export type MatchMethod = "filename" | "capture_time";

export type MatchResult =
  | { status: "matched"; photoId: string; method: MatchMethod }
  | { status: "ambiguous"; candidates: string[] }
  | { status: "unmatched" };

/** Hậu tố hay gặp khi xuất file hậu kỳ — bỏ dần từ cuối tên. */
const EDIT_SUFFIX =
  /[\s_.-]+(?:edit(?:ed)?|final|retouch(?:ed)?|export(?:ed)?|copy|sua|sửa|hdr|pano|bw|web|print|v\d{1,2}|\d{1,2})$/i;
const COPY_NUMBER = /\s*\(\d+\)$/;
const CAPTURE_TOLERANCE_MS = 1000;
const MAX_STRIPS = 4;

function stemOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  return (dot > 0 ? base.slice(0, dot) : base).trim().normalize("NFC").toLowerCase();
}

function groupBy<T>(items: T[], key: (item: T) => string | null | undefined): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    if (!k) continue;
    const list = map.get(k);
    if (list) list.push(item);
    else map.set(k, [item]);
  }
  return map;
}

/** Các dạng tên để tra, theo thứ tự ưu tiên: tên nguyên, rồi bỏ dần hậu tố. */
export function nameVariants(name: string): string[] {
  const variants: string[] = [];
  let current = stemOf(name);
  variants.push(current);
  for (let i = 0; i < MAX_STRIPS; i += 1) {
    const stripped = current.replace(EDIT_SUFFIX, "");
    if (stripped === current || stripped.length === 0) break;
    current = stripped;
    variants.push(current);
  }
  const withoutCopy = current.replace(COPY_NUMBER, "");
  if (withoutCopy !== current && withoutCopy.length > 0) variants.push(withoutCopy);
  return variants;
}

function byCaptureTime(candidates: MatchablePhoto[], capturedAtMs: number | null): MatchablePhoto[] {
  if (capturedAtMs === null) return [];
  return candidates.filter((photo) => {
    if (!photo.exif_captured_at) return false;
    return Math.abs(Date.parse(photo.exif_captured_at) - capturedAtMs) <= CAPTURE_TOLERANCE_MS;
  });
}

export function matchEditedFile(file: EditedFileInfo, photos: MatchablePhoto[]): MatchResult {
  const byStored = groupBy(photos, (p) => (p.stored_base_filename ?? p.original_base_filename).normalize("NFC").toLowerCase());
  const byOriginal = groupBy(photos, (p) => p.original_base_filename.normalize("NFC").toLowerCase());

  for (const variant of nameVariants(file.name)) {
    const stored = byStored.get(variant);
    if (stored && stored.length === 1) return { status: "matched", photoId: stored[0].id, method: "filename" };
    const original = byOriginal.get(variant);
    if (!original) continue;
    if (original.length === 1) return { status: "matched", photoId: original[0].id, method: "filename" };
    // Nhiều ảnh trùng tên gốc (2 máy ảnh) -> giờ chụp quyết định.
    const timed = byCaptureTime(original, file.capturedAtMs);
    if (timed.length === 1) return { status: "matched", photoId: timed[0].id, method: "capture_time" };
    return { status: "ambiguous", candidates: original.map((p) => p.id) };
  }

  const timed = byCaptureTime(photos, file.capturedAtMs);
  if (timed.length === 1) return { status: "matched", photoId: timed[0].id, method: "capture_time" };
  if (timed.length > 1) return { status: "ambiguous", candidates: timed.map((p) => p.id) };
  return { status: "unmatched" };
}

export function matchEditedFiles(files: EditedFileInfo[], photos: MatchablePhoto[]): MatchResult[] {
  return files.map((file) => matchEditedFile(file, photos));
}
