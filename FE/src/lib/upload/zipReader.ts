// Sprint 3 — Streaming ZIP upload: đọc file .zip NGAY TRÊN TRÌNH DUYỆT, không tải cả ZIP lên
// server rồi giải nén ở đó. Chỉ đọc central directory ở cuối file (File.slice — không nạp cả
// ZIP vài chục GB vào RAM), rồi giải nén TỪNG ảnh khi tới lượt upload (DecompressionStream
// "deflate-raw"). Ảnh giải nén ra đi tiếp đúng đường upload thường (preview, checksum, chống
// trùng, file gốc theo storage_policy). Hỗ trợ ZIP64 (> 4 GB / > 65535 file).

import { baseNameOf, isJpegFileName, isRawFileName } from "../photoFormats";

export interface ZipEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  method: number;
  localHeaderOffset: number;
  encrypted: boolean;
  isDirectory: boolean;
  /** Giờ sửa file trong ZIP (DOS time, giờ địa phương), ms epoch. */
  modifiedMs: number;
}

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const MAX_COMMENT = 0xffff;

async function readBytes(blob: Blob, start: number, end: number): Promise<DataView> {
  const buffer = await blob.slice(start, end).arrayBuffer();
  return new DataView(buffer);
}

function u64(view: DataView, offset: number): number {
  return Number(view.getBigUint64(offset, true));
}

function dosTimeToMs(time: number, date: number): number {
  const year = ((date >> 9) & 0x7f) + 1980;
  const month = ((date >> 5) & 0x0f) - 1;
  const day = date & 0x1f;
  return new Date(year, month, day, (time >> 11) & 0x1f, (time >> 5) & 0x3f, (time & 0x1f) * 2).getTime();
}

export class ZipFormatError extends Error {}

/** Liệt kê mọi entry của 1 file ZIP (đọc central directory). */
export async function readZipEntries(zip: Blob): Promise<ZipEntry[]> {
  const tailStart = Math.max(0, zip.size - (22 + MAX_COMMENT));
  const tail = await readBytes(zip, tailStart, zip.size);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i -= 1) {
    if (tail.getUint32(i, true) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipFormatError("Không phải file ZIP hợp lệ (không thấy End of Central Directory)");

  let entryCount = tail.getUint16(eocd + 10, true);
  let cdSize = tail.getUint32(eocd + 12, true);
  let cdOffset = tail.getUint32(eocd + 16, true);
  const needsZip64 = entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff;
  const locatorAt = eocd - 20;
  if (needsZip64 || (locatorAt >= 0 && tail.getUint32(locatorAt, true) === ZIP64_LOCATOR_SIG)) {
    if (locatorAt < 0 || tail.getUint32(locatorAt, true) !== ZIP64_LOCATOR_SIG) {
      throw new ZipFormatError("ZIP64 thiếu locator");
    }
    const zip64EocdOffset = u64(tail, locatorAt + 8);
    const zip64 = await readBytes(zip, zip64EocdOffset, zip64EocdOffset + 56);
    if (zip64.getUint32(0, true) !== ZIP64_EOCD_SIG) throw new ZipFormatError("ZIP64 End of Central Directory hỏng");
    entryCount = u64(zip64, 32);
    cdSize = u64(zip64, 40);
    cdOffset = u64(zip64, 48);
  }

  const cd = await readBytes(zip, cdOffset, cdOffset + cdSize);
  const utf8 = new TextDecoder("utf-8");
  const entries: ZipEntry[] = [];
  let p = 0;
  for (let i = 0; i < entryCount; i += 1) {
    if (p + 46 > cd.byteLength || cd.getUint32(p, true) !== CENTRAL_SIG) {
      throw new ZipFormatError("Central directory hỏng");
    }
    const flags = cd.getUint16(p + 8, true);
    const method = cd.getUint16(p + 10, true);
    const time = cd.getUint16(p + 12, true);
    const date = cd.getUint16(p + 14, true);
    let compressedSize = cd.getUint32(p + 20, true);
    let uncompressedSize = cd.getUint32(p + 24, true);
    const nameLength = cd.getUint16(p + 28, true);
    const extraLength = cd.getUint16(p + 30, true);
    const commentLength = cd.getUint16(p + 32, true);
    let localHeaderOffset = cd.getUint32(p + 42, true);
    const name = utf8.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLength));

    // Trường ZIP64 (0x0001): chỉ chứa các giá trị bị đặt 0xFFFFFFFF, theo đúng thứ tự.
    let e = p + 46 + nameLength;
    const extraEnd = e + extraLength;
    while (e + 4 <= extraEnd) {
      const id = cd.getUint16(e, true);
      const size = cd.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (uncompressedSize === 0xffffffff) { uncompressedSize = u64(cd, q); q += 8; }
        if (compressedSize === 0xffffffff) { compressedSize = u64(cd, q); q += 8; }
        if (localHeaderOffset === 0xffffffff) { localHeaderOffset = u64(cd, q); }
      }
      e += 4 + size;
    }

    entries.push({
      name,
      compressedSize,
      uncompressedSize,
      method,
      localHeaderOffset,
      encrypted: (flags & 0x1) !== 0,
      isDirectory: name.endsWith("/"),
      modifiedMs: dosTimeToMs(time, date),
    });
    p = extraEnd + commentLength;
  }
  return entries;
}

/** Giải nén 1 entry thành File (stream qua DecompressionStream, không giữ bản nén trong RAM). */
export async function extractZipEntry(zip: Blob, entry: ZipEntry): Promise<File> {
  if (entry.encrypted) throw new ZipFormatError(`"${entry.name}" được đặt mật khẩu — không giải nén được`);
  const header = await readBytes(zip, entry.localHeaderOffset, entry.localHeaderOffset + 30);
  if (header.getUint32(0, true) !== LOCAL_SIG) throw new ZipFormatError(`Local header của "${entry.name}" hỏng`);
  const dataStart = entry.localHeaderOffset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
  const data = zip.slice(dataStart, dataStart + entry.compressedSize);
  let blob: Blob;
  if (entry.method === 0) {
    blob = data;
  } else if (entry.method === 8) {
    blob = await new Response(data.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob();
  } else {
    throw new ZipFormatError(`"${entry.name}" dùng kiểu nén ${entry.method} chưa hỗ trợ (chỉ Store/Deflate)`);
  }
  if (blob.size !== entry.uncompressedSize) {
    throw new ZipFormatError(`"${entry.name}" giải nén sai kích thước — file ZIP có thể bị hỏng`);
  }
  const fileName = entry.name.split("/").pop() || entry.name;
  return new File([blob], fileName, { lastModified: entry.modifiedMs, type: isJpegFileName(fileName) ? "image/jpeg" : "" });
}

export interface ZipPhotoItem {
  /** JPG, hoặc RAW với ảnh chỉ có RAW. */
  primary: ZipEntry;
  /** RAW cùng tên khi primary là JPG. */
  raw: ZipEntry | null;
}

/** Ghép ảnh trong ZIP theo thư mục + tên gốc (IMG_0001.JPG + IMG_0001.CR3 = 1 ảnh). */
export function pairZipPhotos(entries: ZipEntry[]): { items: ZipPhotoItem[]; skipped: number } {
  const groups = new Map<string, { jpg?: ZipEntry; raw?: ZipEntry }>();
  let skipped = 0;
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const parts = entry.name.split("/");
    const fileName = parts.pop() ?? "";
    // Rác do macOS/Windows tự thêm khi nén.
    if (parts.includes("__MACOSX") || fileName.startsWith(".") || fileName.toLowerCase() === "thumbs.db") continue;
    const isJpg = isJpegFileName(fileName);
    const isRaw = isRawFileName(fileName);
    if (!isJpg && !isRaw) {
      skipped += 1;
      continue;
    }
    const key = `${parts.join("/")}/${baseNameOf(fileName).toLowerCase()}`;
    const group = groups.get(key) ?? {};
    if (isJpg && !group.jpg) group.jpg = entry;
    else if (isRaw && !group.raw) group.raw = entry;
    else skipped += 1;
    groups.set(key, group);
  }
  const items = [...groups.values()].map((group) => ({
    primary: (group.jpg ?? group.raw)!,
    raw: group.jpg ? group.raw ?? null : null,
  }));
  items.sort((a, b) => a.primary.name.localeCompare(b.primary.name));
  return { items, skipped };
}
