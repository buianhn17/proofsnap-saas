// Trích ảnh JPEG preview mà máy ảnh đã nhúng sẵn trong file RAW, thay vì decode file gốc.
//
// Mọi máy ảnh đều nhúng ít nhất 1 bản JPEG đã xử lý màu sẵn trong file RAW (để màn hình máy
// ảnh hiển thị/zoom). Decode bản ~1600-2000px đó nhanh hơn decode JPEG full 24-60MP cùng
// cặp hàng chục lần, và chỉ cần đọc đúng vài trăm KB tại offset của nó thay vì cả file
// 30-80MB. Vị trí preview theo định dạng:
//   - TIFF-based (CR2, NEF, ARW, DNG, PEF, ORF, RW2...): tag JPEGInterchangeFormat ở các
//     IFD/SubIFD, strip nén JPEG (Compression 6/7), hoặc tag JpgFromRaw (RW2).
//   - CR3: box "PRVW" (~1620x1080) trong uuid box của Canon, và JPEG full-size ở track đầu
//     tiên của moov (đọc bảng stsz/co64 của từng trak — upload cần bản > 1620px).
//   - RAF: JPEG nhúng ngay sau header (offset ở byte 84).
// Chọn preview NHỎ NHẤT nhưng vẫn đạt cạnh dài tối thiểu — đủ chi tiết cho phân tích/upload
// mà decode rẻ nhất. Không có preview đạt chuẩn -> trả null, tầng gọi tự decode JPEG đi kèm
// hoặc giải mã RAW (lib/raw/decodeImage.ts). extractLargestEmbeddedPreview: phương án cuối
// khi cả giải mã RAW cũng thất bại — dùng preview lớn nhất có được dù nhỏ hơn mong muốn.

import { parseJpegHeader, readFileHeader } from "./exifMetadata";
import { TiffReader, findFourcc, isCr3, isRaf } from "./tiffReader";

export interface EmbeddedPreview {
  blob: Blob;
  width: number;
  height: number;
  /** true nếu bản thân JPEG preview có EXIF riêng (trình duyệt sẽ tự xoay theo Orientation
   * của nó khi decode); false -> tầng gọi phải tự xoay theo Orientation của file RAW. */
  hasOwnExif: boolean;
}

interface Candidate {
  offset: number;
  length: number;
}

const TAG_SUBIFDS = 0x014a;
const TAG_COMPRESSION = 0x0103;
const TAG_STRIP_OFFSETS = 0x0111;
const TAG_STRIP_BYTE_COUNTS = 0x0117;
const TAG_JPEG_OFFSET = 0x0201;
const TAG_JPEG_LENGTH = 0x0202;
const TAG_RW2_JPG_FROM_RAW = 0x002e;
// Tối đa số IFD duyệt — chặn vòng lặp vô hạn khi file hỏng có con trỏ IFD tự trỏ vòng.
const MAX_IFDS = 32;
// Đủ để đọc tới SOF của preview (thường nằm trong vài KB đầu, sau bảng lượng tử/EXIF).
const PREVIEW_HEADER_BYTES = 64 * 1024;
// Kiểm thử trên RAW thật (Fujifilm X-T3/X-T4): preview mở đầu bằng APP1 EXIF dài trọn 64 KB
// (+ APP1 thứ 2) -> SOF nằm ở byte 66-78 K, ngoài cửa sổ 64 KB -> preview 4416x2944 bị bỏ qua.
// Không thấy SOF trong 64 KB đầu thì đọc lại tới mức này.
const PREVIEW_HEADER_BYTES_MAX = 1024 * 1024;
// Quét dự phòng tìm JPEG không được thẻ TIFF chuẩn trỏ tới (Olympus ORF để preview trong
// MakerNote riêng của hãng): chỉ quét phần đầu file, preview luôn nằm trước dữ liệu RAW.
const SCAN_BYTES = 4 * 1024 * 1024;
// Preview dài nhất chấp nhận khi phải tự tìm marker EOI.
const SCAN_MAX_JPEG_BYTES = 32 * 1024 * 1024;
const SCAN_CHUNK_BYTES = 1024 * 1024;

function collectTiffCandidates(view: DataView): Candidate[] {
  const reader = TiffReader.open(view, 0);
  if (!reader) return [];

  const candidates: Candidate[] = [];
  const queue: number[] = [reader.firstIfdOffset];
  const visited = new Set<number>();

  while (queue.length > 0 && visited.size < MAX_IFDS) {
    const ifdOffset = queue.shift()!;
    if (visited.has(ifdOffset)) continue;
    visited.add(ifdOffset);
    const ifd = reader.readIfd(ifdOffset);
    if (!ifd) continue;
    const { entries } = ifd;

    const jpegOffset = reader.number(entries.get(TAG_JPEG_OFFSET));
    const jpegLength = reader.number(entries.get(TAG_JPEG_LENGTH));
    if (jpegOffset && jpegLength) {
      candidates.push({ offset: reader.absolute(jpegOffset), length: jpegLength });
    }

    // Strip nén JPEG (Compression 6 = JPEG cũ, 7 = JPEG mới). Chỉ nhận 1 strip duy nhất —
    // preview luôn là 1 khối liền; nhiều strip thường là dữ liệu RAW thật.
    const compression = reader.number(entries.get(TAG_COMPRESSION));
    if (compression === 6 || compression === 7) {
      const offsets = reader.numbers(entries.get(TAG_STRIP_OFFSETS), 2);
      const counts = reader.numbers(entries.get(TAG_STRIP_BYTE_COUNTS), 2);
      if (offsets.length === 1 && counts.length === 1) {
        candidates.push({ offset: reader.absolute(offsets[0]), length: counts[0] });
      }
    }

    const rw2Jpeg = entries.get(TAG_RW2_JPG_FROM_RAW);
    if (rw2Jpeg && rw2Jpeg.type === 7) {
      candidates.push({ offset: rw2Jpeg.valueOffset, length: rw2Jpeg.count });
    }

    for (const subIfd of reader.numbers(entries.get(TAG_SUBIFDS), 8)) queue.push(subIfd);
    if (ifd.nextIfdOffset) queue.push(ifd.nextIfdOffset);
  }
  return candidates;
}

function collectCr3Candidates(bytes: Uint8Array, view: DataView): Candidate[] {
  // Layout box PRVW: [size u32]["PRVW"][header 16 byte][JPEG...]. Không phụ thuộc cứng vào
  // độ dài header — tìm SOI (FF D8) đầu tiên trong box, lấy tới hết box.
  const typePos = findFourcc(bytes, "PRVW");
  if (typePos < 4) return [];
  const boxStart = typePos - 4;
  const boxEnd = boxStart + view.getUint32(boxStart);
  for (let i = typePos + 4; i + 1 < Math.min(boxEnd, bytes.length); i += 1) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd8) {
      return [{ offset: i, length: boxEnd - i }];
    }
  }
  return [];
}

const CONTAINER_BOXES = new Set(["moov", "trak", "mdia", "minf", "stbl"]);

interface Box {
  type: string;
  /** Vị trí đầu dữ liệu (sau header) và cuối box, tuyệt đối trong buffer. */
  start: number;
  end: number;
}

function readBoxes(view: DataView, from: number, to: number): Box[] {
  const boxes: Box[] = [];
  let offset = from;
  while (offset + 8 <= to) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(
      view.getUint8(offset + 4),
      view.getUint8(offset + 5),
      view.getUint8(offset + 6),
      view.getUint8(offset + 7)
    );
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > to) break;
      size = Number(view.getBigUint64(offset + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = to - offset;
    }
    if (size < headerSize) break;
    boxes.push({ type, start: offset + headerSize, end: Math.min(offset + size, to) });
    offset += size;
  }
  return boxes;
}

/**
 * Mẫu (sample) đầu tiên của mỗi trak trong moov của CR3: track 1 là JPEG full-size, các track
 * còn lại là dữ liệu RAW/metadata — inspectCandidate tự loại vì không bắt đầu bằng SOI JPEG.
 * moov nằm sát đầu file (vài chục KB) nên luôn nằm trong vùng header đã nạp.
 */
function collectCr3TrackCandidates(view: DataView): Candidate[] {
  const candidates: Candidate[] = [];
  const top = readBoxes(view, 0, view.byteLength);
  const moov = top.find((box) => box.type === "moov");
  if (!moov) return candidates;

  const visit = (box: Box, track: { size?: number; offset?: number }) => {
    if (box.type === "stsz" && box.start + 12 <= box.end) {
      // version/flags(4) sample_size(4) sample_count(4) [entry_size...]
      const fixed = view.getUint32(box.start + 4);
      const count = view.getUint32(box.start + 8);
      track.size = fixed !== 0 ? fixed : count > 0 && box.start + 16 <= box.end ? view.getUint32(box.start + 12) : undefined;
    } else if (box.type === "co64" && box.start + 16 <= box.end) {
      track.offset = Number(view.getBigUint64(box.start + 8));
    } else if (box.type === "stco" && box.start + 12 <= box.end) {
      track.offset = view.getUint32(box.start + 8);
    } else if (CONTAINER_BOXES.has(box.type)) {
      for (const child of readBoxes(view, box.start, box.end)) visit(child, track);
    }
  };

  for (const trak of readBoxes(view, moov.start, moov.end).filter((box) => box.type === "trak")) {
    const track: { size?: number; offset?: number } = {};
    visit(trak, track);
    if (track.offset && track.size) candidates.push({ offset: track.offset, length: track.size });
  }
  return candidates;
}

function collectRafCandidates(view: DataView): Candidate[] {
  if (view.byteLength < 92) return [];
  return [{ offset: view.getUint32(84), length: view.getUint32(88) }];
}

async function inspectCandidate(
  file: Blob,
  candidate: Candidate
): Promise<(EmbeddedPreview & { longEdge: number }) | null> {
  if (candidate.offset <= 0 || candidate.length <= 0) return null;
  if (candidate.offset + candidate.length > file.size) return null;

  const readHeader = async (bytes: number) =>
    new Uint8Array(await file.slice(candidate.offset, candidate.offset + Math.min(candidate.length, bytes)).arrayBuffer());
  let header = await readHeader(PREVIEW_HEADER_BYTES);
  let info = parseJpegHeader(new DataView(header.buffer), 0);
  if (!info && candidate.length > PREVIEW_HEADER_BYTES && header[0] === 0xff && header[1] === 0xd8) {
    header = await readHeader(PREVIEW_HEADER_BYTES_MAX);
    info = parseJpegHeader(new DataView(header.buffer), 0);
  }
  if (!info || !info.displayable || info.width === 0 || info.height === 0) return null;

  return {
    blob: file.slice(candidate.offset, candidate.offset + candidate.length, "image/jpeg"),
    width: info.width,
    height: info.height,
    longEdge: Math.max(info.width, info.height),
    hasOwnExif: info.exifTiffOffset !== null,
  };
}

/**
 * Vị trí marker EOI (FF D9) kết thúc JPEG bắt đầu ở `start`: đi theo các segment tới SOS, rồi
 * dò dữ liệu nén (trong dữ liệu nén, FF luôn đi kèm 00 hoặc marker RSTn nên FF D9 đầu tiên
 * chính là điểm kết thúc). null nếu không thấy trong SCAN_MAX_JPEG_BYTES.
 */
async function findJpegEnd(file: Blob, start: number): Promise<number | null> {
  const limit = Math.min(file.size, start + SCAN_MAX_JPEG_BYTES);
  let position = start + 2;
  // Đi qua các segment có độ dài tới SOS.
  for (;;) {
    const head = new Uint8Array(await file.slice(position, position + 4).arrayBuffer());
    if (head.length < 4 || head[0] !== 0xff) return null;
    const marker = head[1];
    const length = (head[2] << 8) | head[3];
    if (length < 2) return null;
    position += 2 + length;
    if (marker === 0xda) break;
    if (position >= limit) return null;
  }
  let previous = 0;
  while (position < limit) {
    const chunk = new Uint8Array(await file.slice(position, Math.min(limit, position + SCAN_CHUNK_BYTES)).arrayBuffer());
    if (chunk.length === 0) return null;
    for (let i = 0; i < chunk.length; i += 1) {
      if (previous === 0xff && chunk[i] === 0xd9) return position + i + 1;
      previous = chunk[i];
    }
    position += chunk.length;
  }
  return null;
}

/** Dự phòng: quét JPEG nằm trong phần đầu file (MakerNote...) khi thẻ TIFF chuẩn không trỏ tới. */
async function scanForJpegCandidates(file: Blob): Promise<Candidate[]> {
  const bytes = new Uint8Array(await file.slice(0, Math.min(file.size, SCAN_BYTES)).arrayBuffer());
  const candidates: Candidate[] = [];
  for (let i = 0; i + 4 < bytes.length && candidates.length < 8; i += 1) {
    // SOI + marker segment hợp lệ (APPn / DQT / DHT / SOF) — loại phần lớn khớp ngẫu nhiên.
    if (bytes[i] !== 0xff || bytes[i + 1] !== 0xd8 || bytes[i + 2] !== 0xff) continue;
    const marker = bytes[i + 3];
    if (!(marker >= 0xe0 || marker === 0xdb || marker === 0xc4 || marker === 0xc0 || marker === 0xc2)) continue;
    const info = parseJpegHeader(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), i);
    if (!info || !info.displayable || Math.max(info.width, info.height) < 320) continue;
    const end = await findJpegEnd(file, i);
    if (end !== null) candidates.push({ offset: i, length: end - i });
  }
  return candidates;
}

/** Mọi preview JPEG nhúng giải mã được trong file (đã kiểm tra header). Rỗng nếu không phải
 * RAW hỗ trợ hoặc file hỏng. */
async function listEmbeddedPreviews(file: Blob) {
  const bytes = await readFileHeader(file);
  if (bytes.length < 16) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const candidates = isCr3(bytes)
    ? [...collectCr3Candidates(bytes, view), ...collectCr3TrackCandidates(view)]
    : isRaf(bytes)
      ? collectRafCandidates(view)
      : collectTiffCandidates(view);

  const seen = new Set<number>();
  const unique = candidates.filter((c) => !seen.has(c.offset) && seen.add(c.offset));
  const previews = (
    await Promise.all(unique.map((c) => inspectCandidate(file, c).catch(() => null)))
  ).filter((p): p is NonNullable<typeof p> => p !== null);
  // Không có preview nào đủ dùng theo cấu trúc chuẩn (VD Olympus ORF chỉ có thumbnail 160px
  // ở IFD, preview thật trong MakerNote) -> quét dự phòng.
  if (previews.every((p) => p.longEdge < 1000)) {
    const scanned = (await scanForJpegCandidates(file)).filter((c) => !seen.has(c.offset));
    for (const candidate of scanned) {
      const preview = await inspectCandidate(file, candidate).catch(() => null);
      if (preview) previews.push(preview);
    }
  }
  return previews;
}

function toPreview(p: EmbeddedPreview): EmbeddedPreview {
  return { blob: p.blob, width: p.width, height: p.height, hasOwnExif: p.hasOwnExif };
}

/**
 * Preview JPEG nhúng nhỏ nhất có cạnh dài >= minLongEdgePx, hoặc null nếu file không phải
 * RAW hỗ trợ / không có preview đủ lớn / file hỏng. Không bao giờ ném lỗi.
 */
export async function extractEmbeddedPreview(
  file: Blob,
  minLongEdgePx: number
): Promise<EmbeddedPreview | null> {
  try {
    const previews = (await listEmbeddedPreviews(file)).filter((p) => p.longEdge >= minLongEdgePx);
    if (previews.length === 0) return null;
    return toPreview(previews.reduce((best, p) => (p.longEdge < best.longEdge ? p : best)));
  } catch {
    return null;
  }
}

/** Preview nhúng LỚN NHẤT bất kể kích thước — phương án cuối khi không giải mã được RAW. */
export async function extractLargestEmbeddedPreview(file: Blob): Promise<EmbeddedPreview | null> {
  try {
    const previews = await listEmbeddedPreviews(file);
    if (previews.length === 0) return null;
    return toPreview(previews.reduce((best, p) => (p.longEdge > best.longEdge ? p : best)));
  } catch {
    return null;
  }
}
