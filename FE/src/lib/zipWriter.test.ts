import { describe, expect, it } from "vitest";
import { listZipEntryNames, analyzePhotoStructure, type InventoryFile } from "./crewFolderScan";
import { crc32Update, dosDateTime, predictZipSize, writeZip, type ZipSink, type ZipSourceEntry } from "./zipWriter";
import { renderRawZipName, fileSafeDate, DEFAULT_RAW_ZIP_NAME_TEMPLATE } from "./rawZipName";
import { freeName } from "./rawZipPack";

/** Đích ghi trong bộ nhớ, cho ghi ở vị trí bất kỳ như FileSystemWritableFileStream. */
function memorySink() {
  let buf = new Uint8Array(1024);
  let length = 0;
  const sink: ZipSink = {
    async write(data, position) {
      const end = position + data.length;
      if (end > buf.length) {
        const next = new Uint8Array(Math.max(end, buf.length * 2));
        next.set(buf.subarray(0, length));
        buf = next;
      }
      buf.set(data, position);
      length = Math.max(length, end);
    },
  };
  return { sink, bytes: () => buf.slice(0, length) };
}

function bytesOf(text: string, repeat = 1): Uint8Array {
  const one = new TextEncoder().encode(text);
  const out = new Uint8Array(one.length * repeat);
  for (let i = 0; i < repeat; i++) out.set(one, i * one.length);
  return out;
}

function entry(name: string, data: Uint8Array, lastModified = Date.UTC(2026, 10, 27, 7, 30, 0)): ZipSourceEntry {
  return { name, file: new File([data as Uint8Array<ArrayBuffer>], name.split("/").at(-1)!, { lastModified }) };
}

interface Parsed { name: string; crc: number; size: number; offset: number; data: Uint8Array; method: number; flags: number }

/** Đọc lại zip độc lập với writer: EOCD (+ZIP64) → central directory → local header → dữ liệu. */
function parseZip(zip: Uint8Array): Parsed[] {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = zip.length - 22;
  while (eocd >= 0 && v.getUint32(eocd, true) !== 0x06054b50) eocd--;
  expect(eocd).toBeGreaterThanOrEqual(0);
  let count = v.getUint16(eocd + 10, true);
  let cdOffset = v.getUint32(eocd + 16, true);
  if (count === 0xffff || cdOffset === 0xffffffff) {
    const locator = eocd - 20;
    expect(v.getUint32(locator, true)).toBe(0x07064b50);
    const rec = Number(v.getBigUint64(locator + 8, true));
    expect(v.getUint32(rec, true)).toBe(0x06064b50);
    count = Number(v.getBigUint64(rec + 32, true));
    cdOffset = Number(v.getBigUint64(rec + 48, true));
  }
  const out: Parsed[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(p, true)).toBe(0x02014b50);
    const flags = v.getUint16(p + 8, true);
    const method = v.getUint16(p + 10, true);
    const crc = v.getUint32(p + 16, true);
    let size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true);
    const extraLen = v.getUint16(p + 30, true);
    const commentLen = v.getUint16(p + 32, true);
    let offset = v.getUint32(p + 42, true);
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen));
    let x = p + 46 + nameLen;
    const end = x + extraLen;
    while (x < end) {
      const id = v.getUint16(x, true);
      const len = v.getUint16(x + 2, true);
      if (id === 0x0001) {
        let q = x + 4;
        if (size === 0xffffffff) { size = Number(v.getBigUint64(q, true)); q += 16; }
        if (offset === 0xffffffff) offset = Number(v.getBigUint64(q, true));
      }
      x += 4 + len;
    }
    expect(v.getUint32(offset, true)).toBe(0x04034b50);
    expect(v.getUint32(offset + 14, true)).toBe(crc); // CRC đã được ghi đè vào local header
    const localName = v.getUint16(offset + 26, true);
    const localExtra = v.getUint16(offset + 28, true);
    const dataStart = offset + 30 + localName + localExtra;
    out.push({ name, crc, size, offset, method, flags, data: zip.subarray(dataStart, dataStart + size) });
    p = end + commentLen;
  }
  return out;
}

describe("crc32", () => {
  it("matches the standard check value and is incremental", () => {
    const data = bytesOf("123456789");
    expect(crc32Update(0, data)).toBe(0xcbf43926);
    expect(crc32Update(crc32Update(0, data.subarray(0, 4)), data.subarray(4))).toBe(0xcbf43926);
    expect(crc32Update(0, new Uint8Array())).toBe(0);
  });
});

describe("writeZip (store)", () => {
  it("writes a zip whose central directory, local headers, CRC and data read back exactly", async () => {
    const a = bytesOf("RAW-A-", 50_000); // 300 KB, nhiều khúc
    const b = bytesOf("xmp");
    const entries = [entry("RAW/IMG_0001.CR3", a), entry("RAW/IMG_0001.xmp", b), entry("RAW/Ảnh đẹp.NEF", new Uint8Array())];
    const { sink, bytes } = memorySink();
    const progress: number[] = [];
    const result = await writeZip(sink, entries, { chunkSize: 64 * 1024, onProgress: (p) => progress.push(p.bytesDone) });
    const zip = bytes();

    expect(result).toEqual({ entries: 3, bytes: zip.length, zip64: false });
    expect(predictZipSize(entries)).toBe(zip.length);
    expect(progress.at(-1)).toBe(a.length + b.length);
    const parsed = parseZip(zip);
    expect(parsed.map((p) => p.name)).toEqual(["RAW/IMG_0001.CR3", "RAW/IMG_0001.xmp", "RAW/Ảnh đẹp.NEF"]);
    expect(parsed.every((p) => p.method === 0 && (p.flags & 0x0800) !== 0)).toBe(true);
    expect(parsed[0].data).toEqual(a);
    expect(parsed[0].crc).toBe(crc32Update(0, a));
    expect(parsed[1].data).toEqual(b);
    expect(parsed[2].size).toBe(0);
    // Trình đọc mục lục dùng ở bước kiểm tra cấu trúc bàn giao đọc được file này.
    expect(await listZipEntryNames(new File([zip], "x.zip"))).toEqual(parsed.map((p) => p.name));
  });

  it("switches to ZIP64 records when sizes, offsets or counts pass the limits", async () => {
    const entries = Array.from({ length: 5 }, (_, i) => entry(`RAW/IMG_${i}.ARW`, bytesOf(`file-${i}-`, 40)));
    const { sink, bytes } = memorySink();
    const opts = { zip64SizeThreshold: 200, zip64CountThreshold: 4 };
    const result = await writeZip(sink, entries, opts);
    const zip = bytes();
    expect(result.zip64).toBe(true);
    expect(predictZipSize(entries, opts)).toBe(zip.length);
    const parsed = parseZip(zip);
    expect(parsed).toHaveLength(5);
    parsed.forEach((p, i) => {
      expect(p.data).toEqual(bytesOf(`file-${i}-`, 40));
      expect(p.crc).toBe(crc32Update(0, p.data));
    });
    expect(parsed[4].offset).toBeGreaterThan(200); // offset nằm trong extra ZIP64
    expect(await listZipEntryNames(new File([zip], "x.zip"))).toHaveLength(5);
  });

  it("normalises macOS NFD names to NFC and refuses duplicates and folders", async () => {
    const nfd = "RAW/Ành.CR3".normalize("NFD");
    const { sink, bytes } = memorySink();
    await writeZip(sink, [entry(nfd, bytesOf("x"))]);
    expect(parseZip(bytes())[0].name).toBe("RAW/Ành.CR3".normalize("NFC"));

    await expect(writeZip(memorySink().sink, [entry("RAW/a.CR3", bytesOf("1")), entry("RAW/a.CR3", bytesOf("2"))])).rejects.toThrow(/Trùng tên/);
    await expect(writeZip(memorySink().sink, [entry("RAW/", bytesOf("1"))])).rejects.toThrow(/không hợp lệ/);
  });

  it("stops when aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(writeZip(memorySink().sink, [entry("RAW/a.CR3", bytesOf("1"))], { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stores the file time in MS-DOS format", () => {
    const { time, date } = dosDateTime(new Date(2026, 10, 27, 14, 31, 59).getTime());
    expect(date).toBe(((2026 - 1980) << 9) | (11 << 5) | 27);
    expect(time).toBe((14 << 11) | (31 << 5) | 29);
    expect(dosDateTime(new Date(1970, 0, 1).getTime()).date >> 9).toBe(0); // trước 1980 → 1980
  });
});

describe("raw zip name", () => {
  const vars = { ngay: fileSafeDate("2026-11-27"), tho: "Nguyễn Văn A", vai_tro: "Lead", so_file: 850, lop: "12A5", truong: "THPT Kim Liên", ma_show: "KL12A5-89" };
  it("renders the default and custom templates", () => {
    expect(renderRawZipName(null, vars)).toBe("27.11.2026 Nguyễn Văn A Lead 850 file 12A5 THPT Kim Liên - RAW.zip");
    expect(renderRawZipName(DEFAULT_RAW_ZIP_NAME_TEMPLATE, vars)).toBe(renderRawZipName("", vars));
    expect(renderRawZipName("{ma_show}_{tho}_RAW", vars)).toBe("KL12A5-89_Nguyễn Văn A_RAW.zip");
  });
  it("removes characters that file systems refuse and never returns an empty name", () => {
    expect(renderRawZipName("{tho}: {lop}", { ...vars, tho: 'A/B "C"' })).toBe("A-B -C - 12A5.zip");
    expect(renderRawZipName("{tho}.zip", { tho: "" })).toBe("RAW.zip");
    expect(renderRawZipName("  ..{lop}. ", vars)).toBe("12A5.zip");
  });
});

describe("hand-over structure after packing", () => {
  function fixture(relativePath: string, data: Uint8Array = new Uint8Array()): InventoryFile {
    const name = relativePath.split("/").at(-1)!;
    return {
      relativePath,
      extension: name.split(".").at(-1)!.toLowerCase(),
      file: new File([data as Uint8Array<ArrayBuffer>], name),
      handle: {} as FileSystemFileHandle,
      parentDirHandle: {} as FileSystemDirectoryHandle,
    };
  }
  async function zipOf(names: string[]): Promise<Uint8Array> {
    const { sink, bytes } = memorySink();
    await writeZip(sink, names.map((n) => entry(n, bytesOf(n))));
    return bytes();
  }
  const scan = (files: InventoryFile[]) =>
    analyzePhotoStructure({ folderName: "Show", rootHandle: {} as FileSystemDirectoryHandle, files });

  it("accepts the zip + JPG folder and warns (without blocking) when the RAW folder was kept", async () => {
    const zip = await zipOf(["RAW/IMG_1.CR3", "RAW/IMG_2.CR3"]);
    const s = await scan([
      fixture("Show RAW.zip", zip), fixture("RAW/IMG_1.CR3"), fixture("RAW/IMG_2.CR3"),
      fixture("JPG/IMG_1.JPG"), fixture("JPG/IMG_2.JPG"),
    ]);
    expect(s.valid).toBe(true);
    expect(s.keptRawFolder).toBe("RAW");
    expect(s.rawContainer).toMatchObject({ kind: "archive", rawCount: 2 });
    expect(s.checks).toContainEqual(expect.objectContaining({ id: "raw-folder-kept", ok: false, blocking: false }));
  });

  it("still blocks a RAW folder that differs from the zip, and an unreadable zip", async () => {
    const zip = await zipOf(["RAW/IMG_1.CR3"]);
    const differs = await scan([fixture("a.zip", zip), fixture("RAW/IMG_1.CR3"), fixture("RAW/IMG_2.CR3"), fixture("JPG/IMG_1.JPG")]);
    expect(differs.valid).toBe(false);
    expect(differs.checks).toContainEqual(expect.objectContaining({ id: "raw", ok: false }));

    const broken = await scan([fixture("a.zip", bytesOf("not a zip")), fixture("JPG/IMG_1.JPG")]);
    expect(broken.valid).toBe(false);
    expect(broken.checks).toContainEqual(expect.objectContaining({ id: "archive-readable", ok: false, blocking: true }));
  });
});

describe("freeName (never overwrite an existing archive)", () => {
  const dirWith = (names: string[]) =>
    ({
      async *keys() {
        yield* names;
      },
    }) as unknown as FileSystemDirectoryHandle;

  it("keeps the name when nothing clashes", async () => {
    expect(await freeName(dirWith(["RAW", "JPG"]), "12A5 RAW.zip")).toBe("12A5 RAW.zip");
  });

  it("treats case and NFD (macOS) variants as the same file", async () => {
    const nfd = "Lớp 12A5 RAW.zip".normalize("NFD").toUpperCase();
    expect(await freeName(dirWith([nfd]), "Lớp 12A5 RAW.zip")).toBe("Lớp 12A5 RAW (2).zip");
    expect(await freeName(dirWith([nfd, "lớp 12a5 raw (2).zip"]), "Lớp 12A5 RAW.zip")).toBe("Lớp 12A5 RAW (3).zip");
  });
});
