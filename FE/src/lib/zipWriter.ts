// Bàn giao Ekip — ghi file .zip NGAY TRÊN TRÌNH DUYỆT, không cần phần mềm nén.
//
// Chỉ "đóng gói" (method 0 = store), không nén: RAW đã được máy ảnh nén sẵn nên deflate chỉ bớt
// vài % mà tốn nhiều lần thời gian — đóng gói chạy gần bằng tốc độ ổ đĩa. Đọc/ghi từng khúc (không
// nạp cả file RAW 30-80 MB vào RAM). CRC32 tính trong lúc ghi rồi GHI ĐÈ lại vào local header
// (FileSystemWritableFileStream cho ghi ở vị trí bất kỳ) — không dùng "data descriptor" (bit 3),
// để Finder, Windows Explorer, 7-Zip, WinRAR đều mở được.
// Tự chuyển sang ZIP64 khi cần: file >= 4 GB, archive > 4 GB (show RAW thường 20-60 GB) hoặc
// > 65 535 file. Tên file ghi UTF-8 (cờ bit 11), chuẩn hoá NFC — macOS trả tên dạng NFD.

/** Đích ghi có thể ghi ở vị trí bất kỳ (FileSystemWritableFileStream, hoặc bộ nhớ khi test). */
export interface ZipSink {
  write(data: Uint8Array, position: number): Promise<void>;
}

export interface ZipSourceEntry {
  /** Đường dẫn trong zip, dùng "/" (VD "RAW/IMG_0001.CR3"). */
  name: string;
  /** File (hoặc Blob có lastModified) để đọc nội dung theo khúc. */
  file: Blob & { lastModified?: number };
}

export interface ZipProgress {
  entriesDone: number;
  entriesTotal: number;
  bytesDone: number;
  bytesTotal: number;
  currentName: string | null;
}

export interface ZipWriteOptions {
  onProgress?: (progress: ZipProgress) => void;
  signal?: AbortSignal;
  /** Kích thước khúc đọc (mặc định 4 MB). */
  chunkSize?: number;
  /** Chỉ dùng khi test: ngưỡng chuyển sang ZIP64 (mặc định 0xFFFFFFFF / 0xFFFF). */
  zip64SizeThreshold?: number;
  zip64CountThreshold?: number;
}

export interface ZipWriteResult {
  entries: number;
  /** Tổng dung lượng file .zip đã ghi. */
  bytes: number;
  zip64: boolean;
}

const MAX_U32 = 0xffffffff;
const MAX_U16 = 0xffff;
const FLAG_UTF8 = 0x0800;
const VERSION_DEFAULT = 20;
const VERSION_ZIP64 = 45;

// ------------------------------------------------------------------ CRC-32 (IEEE 802.3)

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** Cập nhật CRC đang chạy (truyền 0 cho khúc đầu tiên). */
export function crc32Update(crc: number, data: Uint8Array): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

// ------------------------------------------------------------------ tiện ích

/** Ngày giờ kiểu MS-DOS (giờ địa phương, độ chính xác 2 giây; trước 1980 thì lấy 1980). */
export function dosDateTime(ms: number): { time: number; date: number } {
  const d = new Date(ms);
  const year = Math.max(1980, Math.min(2107, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

class Bytes {
  private readonly view: DataView;
  readonly buffer: Uint8Array;
  private p = 0;
  constructor(size: number) {
    this.buffer = new Uint8Array(size);
    this.view = new DataView(this.buffer.buffer);
  }
  u16(v: number) { this.view.setUint16(this.p, v, true); this.p += 2; return this; }
  u32(v: number) { this.view.setUint32(this.p, v >>> 0, true); this.p += 4; return this; }
  u64(v: number) { this.view.setBigUint64(this.p, BigInt(v), true); this.p += 8; return this; }
  raw(b: Uint8Array) { this.buffer.set(b, this.p); this.p += b.length; return this; }
}

function abortError(): DOMException {
  return new DOMException("Đã huỷ đóng gói", "AbortError");
}

/** Tổng dung lượng file .zip sẽ ghi (để báo trước cho thợ, kiểm tra sau khi ghi). */
export function predictZipSize(entries: ZipSourceEntry[], options: Pick<ZipWriteOptions, "zip64SizeThreshold" | "zip64CountThreshold"> = {}): number {
  const sizeLimit = options.zip64SizeThreshold ?? MAX_U32;
  const countLimit = options.zip64CountThreshold ?? MAX_U16;
  const encoder = new TextEncoder();
  let offset = 0;
  let central = 0;
  for (const e of entries) {
    const nameLen = encoder.encode(e.name.normalize("NFC")).length;
    const bigSize = e.file.size >= sizeLimit;
    const bigOffset = offset >= sizeLimit;
    offset += 30 + nameLen + (bigSize ? 20 : 0) + e.file.size;
    central += 46 + nameLen + ((bigSize || bigOffset) ? 4 + (bigSize ? 16 : 0) + (bigOffset ? 8 : 0) : 0);
  }
  const needs64 = entries.length >= countLimit || offset >= sizeLimit || central >= sizeLimit;
  return offset + central + (needs64 ? 56 + 20 : 0) + 22;
}

// ------------------------------------------------------------------ ghi

export async function writeZip(
  sink: ZipSink,
  entries: ZipSourceEntry[],
  options: ZipWriteOptions = {}
): Promise<ZipWriteResult> {
  const sizeLimit = options.zip64SizeThreshold ?? MAX_U32;
  const countLimit = options.zip64CountThreshold ?? MAX_U16;
  const chunkSize = options.chunkSize ?? 4 * 1024 * 1024;
  const encoder = new TextEncoder();
  const bytesTotal = entries.reduce((sum, e) => sum + e.file.size, 0);
  const seen = new Set<string>();

  interface Written { name: Uint8Array; crc: number; size: number; offset: number; time: number; date: number; bigSize: boolean }
  const written: Written[] = [];
  let position = 0;
  let bytesDone = 0;
  let anyZip64 = false;

  const report = (currentName: string | null) =>
    options.onProgress?.({ entriesDone: written.length, entriesTotal: entries.length, bytesDone, bytesTotal, currentName });

  for (const entry of entries) {
    if (options.signal?.aborted) throw abortError();
    const normalized = entry.name.normalize("NFC").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!normalized || normalized.endsWith("/")) throw new Error(`Tên file trong zip không hợp lệ: "${entry.name}"`);
    if (seen.has(normalized)) throw new Error(`Trùng tên file trong zip: "${normalized}"`);
    seen.add(normalized);

    const name = encoder.encode(normalized);
    const size = entry.file.size;
    const bigSize = size >= sizeLimit;
    anyZip64 ||= bigSize;
    const { time, date } = dosDateTime(entry.file.lastModified ?? Date.now());
    const headerOffset = position;

    const header = new Bytes(30 + name.length + (bigSize ? 20 : 0))
      .u32(0x04034b50)
      .u16(bigSize ? VERSION_ZIP64 : VERSION_DEFAULT)
      .u16(FLAG_UTF8)
      .u16(0) // store
      .u16(time)
      .u16(date)
      .u32(0) // CRC — ghi đè sau khi đọc xong file
      .u32(bigSize ? MAX_U32 : size)
      .u32(bigSize ? MAX_U32 : size)
      .u16(name.length)
      .u16(bigSize ? 20 : 0)
      .raw(name);
    if (bigSize) header.u16(0x0001).u16(16).u64(size).u64(size);
    await sink.write(header.buffer, position);
    position += header.buffer.length;
    report(normalized);

    let crc = 0;
    let read = 0;
    const reader = entry.file.stream().getReader();
    try {
      // Gom thành khúc lớn: ghi ít lần hơn, nhanh hơn rõ rệt với FileSystemWritableFileStream.
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      const flush = async () => {
        if (pendingBytes === 0) return;
        const block = pending.length === 1 ? pending[0] : concat(pending, pendingBytes);
        await sink.write(block, position);
        position += block.length;
        bytesDone += block.length;
        pending = [];
        pendingBytes = 0;
        report(normalized);
      };
      for (;;) {
        if (options.signal?.aborted) throw abortError();
        const { done, value } = await reader.read();
        if (done) break;
        crc = crc32Update(crc, value);
        read += value.length;
        pending.push(value);
        pendingBytes += value.length;
        if (pendingBytes >= chunkSize) await flush();
      }
      await flush();
    } finally {
      reader.releaseLock();
    }
    if (read !== size) {
      throw new Error(`File "${normalized}" đã thay đổi trong lúc đóng gói (${read} ≠ ${size} byte) — hãy thử lại.`);
    }
    const crcBytes = new Bytes(4).u32(crc).buffer;
    await sink.write(crcBytes, headerOffset + 14);
    written.push({ name, crc, size, offset: headerOffset, time, date, bigSize });
    report(null);
  }

  // Central directory
  const cdOffset = position;
  for (const w of written) {
    const bigOffset = w.offset >= sizeLimit;
    const extraLen = w.bigSize || bigOffset ? 4 + (w.bigSize ? 16 : 0) + (bigOffset ? 8 : 0) : 0;
    anyZip64 ||= bigOffset;
    const needs64 = w.bigSize || bigOffset;
    const cd = new Bytes(46 + w.name.length + extraLen)
      .u32(0x02014b50)
      .u16(needs64 ? VERSION_ZIP64 : VERSION_DEFAULT) // version made by (MS-DOS)
      .u16(needs64 ? VERSION_ZIP64 : VERSION_DEFAULT)
      .u16(FLAG_UTF8)
      .u16(0)
      .u16(w.time)
      .u16(w.date)
      .u32(w.crc)
      .u32(w.bigSize ? MAX_U32 : w.size)
      .u32(w.bigSize ? MAX_U32 : w.size)
      .u16(w.name.length)
      .u16(extraLen)
      .u16(0) // comment
      .u16(0) // disk start
      .u16(0) // internal attrs
      .u32(0) // external attrs
      .u32(bigOffset ? MAX_U32 : w.offset)
      .raw(w.name);
    if (extraLen) {
      cd.u16(0x0001).u16(extraLen - 4);
      if (w.bigSize) cd.u64(w.size).u64(w.size);
      if (bigOffset) cd.u64(w.offset);
    }
    await sink.write(cd.buffer, position);
    position += cd.buffer.length;
  }
  const cdSize = position - cdOffset;
  const count = written.length;
  const needs64 = count >= countLimit || cdOffset >= sizeLimit || cdSize >= sizeLimit;
  if (needs64) {
    anyZip64 = true;
    const zip64EocdOffset = position;
    const rec = new Bytes(56 + 20)
      .u32(0x06064b50)
      .u64(44)
      .u16(VERSION_ZIP64)
      .u16(VERSION_ZIP64)
      .u32(0)
      .u32(0)
      .u64(count)
      .u64(count)
      .u64(cdSize)
      .u64(cdOffset)
      // locator
      .u32(0x07064b50)
      .u32(0)
      .u64(zip64EocdOffset)
      .u32(1);
    await sink.write(rec.buffer, position);
    position += rec.buffer.length;
  }
  const eocd = new Bytes(22)
    .u32(0x06054b50)
    .u16(0)
    .u16(0)
    .u16(needs64 ? MAX_U16 : count)
    .u16(needs64 ? MAX_U16 : count)
    .u32(needs64 ? MAX_U32 : cdSize)
    .u32(needs64 ? MAX_U32 : cdOffset)
    .u16(0);
  await sink.write(eocd.buffer, position);
  position += eocd.buffer.length;
  report(null);
  return { entries: count, bytes: position, zip64: anyZip64 };
}

function concat(parts: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

/** Bọc FileSystemWritableFileStream thành ZipSink. */
export function writableSink(writable: FileSystemWritableFileStream): ZipSink {
  return {
    write: (data, position) => writable.write({ type: "write", position, data: data as Uint8Array<ArrayBuffer> }),
  };
}
