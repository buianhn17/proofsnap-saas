// Đọc preview nhúng (CR3 full-size qua bảng trak) và EXIF máy ảnh từ file RAW dựng tay —
// kiểm tra bộ phân tích nhị phân không cần file RAW thật.
import { describe, expect, it } from "vitest";
import { extractEmbeddedPreview, extractLargestEmbeddedPreview } from "../embeddedPreview";
import { parseMetadataFromHeader } from "../exifMetadata";
import { toImageData } from "../../raw/libRawDecoder";

/** JPEG tối thiểu đủ cho parseJpegHeader: SOI + SOF0 (kích thước) + EOI. */
function fakeJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03,
    0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  const body = concat(payload);
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function u32(...values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  values.forEach((v, i) => new DataView(out.buffer).setUint32(i * 4, v));
  return out;
}

function u64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

/** trak tối giản: stsz (1 mẫu) + co64 (1 chunk) trỏ tới dữ liệu ở `offset`. */
function trak(offset: number, size: number): Uint8Array {
  const stsz = box("stsz", u32(0, 0, 1, size));
  const co64 = box("co64", u32(0, 1), u64(offset));
  return box("trak", box("mdia", box("minf", box("stbl", stsz, co64))));
}

function fakeCr3(): Blob {
  const ftyp = box("ftyp", new TextEncoder().encode("crx "), u32(1));
  const full = fakeJpeg(6000, 4000);
  const notJpeg = new Uint8Array(64).fill(0x42); // track RAW — không phải JPEG
  // Dựng 2 lần: lần đầu để biết độ dài moov, lần sau với offset thật.
  const build = (fullOffset: number, rawOffset: number) =>
    box("moov", trak(fullOffset, full.length), trak(rawOffset, notJpeg.length));
  const moovLength = build(0, 0).length;
  const fullOffset = ftyp.length + moovLength + 8;
  const rawOffset = fullOffset + full.length;
  const mdat = box("mdat", full, notJpeg);
  return new Blob([concat([ftyp, build(fullOffset, rawOffset), mdat]) as BlobPart]);
}

describe("CR3 embedded previews", () => {
  it("finds the full-size JPEG in track 1 and ignores raw tracks", async () => {
    const file = fakeCr3();
    const preview = await extractEmbeddedPreview(file, 2560);
    expect(preview).not.toBeNull();
    expect([preview!.width, preview!.height]).toEqual([6000, 4000]);
    const largest = await extractLargestEmbeddedPreview(file);
    expect(largest?.width).toBe(6000);
  });

  it("returns null when no preview is large enough", async () => {
    expect(await extractEmbeddedPreview(fakeCr3(), 8000)).toBeNull();
  });
});

/** TIFF little-endian: IFD0 (Make, Model, ExifIFD) + Exif IFD (giờ chụp, serial, ống kính). */
function fakeTiffRaw(): Uint8Array {
  const strings: [number, string][] = [];
  const entries0: [number, number, number, number][] = [];
  const entriesExif: [number, number, number, number][] = [];
  const buf = new Uint8Array(4096);
  const view = new DataView(buf.buffer);
  buf.set([0x49, 0x49, 0x2a, 0x00]);
  view.setUint32(4, 8, true);
  let dataOffset = 1024;
  const ascii = (tag: number, text: string, list: typeof entries0) => {
    const value = `${text}\0`;
    strings.push([dataOffset, value]);
    list.push([tag, 2, value.length, dataOffset]);
    dataOffset += value.length + (value.length % 2);
  };
  ascii(0x010f, "Canon", entries0);
  ascii(0x0110, "Canon EOS R5", entries0);
  const exifIfdOffset = 512;
  entries0.push([0x8769, 4, 1, exifIfdOffset]);
  ascii(0x9003, "2026:11:20 09:15:30", entriesExif);
  ascii(0xa431, "  0123 4567 ", entriesExif);
  ascii(0xa434, "RF70-200mm F2.8 L IS USM", entriesExif);

  const writeIfd = (at: number, list: typeof entries0) => {
    list.sort((a, b) => a[0] - b[0]);
    view.setUint16(at, list.length, true);
    list.forEach(([tag, type, count, value], i) => {
      const e = at + 2 + i * 12;
      view.setUint16(e, tag, true);
      view.setUint16(e + 2, type, true);
      view.setUint32(e + 4, count, true);
      view.setUint32(e + 8, value, true);
    });
    view.setUint32(at + 2 + list.length * 12, 0, true);
  };
  writeIfd(8, entries0);
  writeIfd(exifIfdOffset, entriesExif);
  for (const [offset, text] of strings) {
    for (let i = 0; i < text.length; i += 1) buf[offset + i] = text.charCodeAt(i);
  }
  return buf;
}

describe("EXIF camera identity", () => {
  it("reads make, model, body serial and lens from a TIFF-based RAW", () => {
    const meta = parseMetadataFromHeader(fakeTiffRaw());
    expect(meta.cameraMake).toBe("Canon");
    expect(meta.cameraModel).toBe("Canon EOS R5");
    expect(meta.cameraSerial).toBe("0123 4567");
    expect(meta.lensModel).toBe("RF70-200mm F2.8 L IS USM");
    expect(meta.capturedAtMs).toBe(new Date(2026, 10, 20, 9, 15, 30).getTime());
  });
});

describe("LibRaw output conversion", () => {
  // Môi trường test (Node) không có ImageData của trình duyệt.
  class FakeImageData {
    data: Uint8ClampedArray;
    width: number;
    height: number;
    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  }
  (globalThis as unknown as { ImageData: unknown }).ImageData ??= FakeImageData;

  it("expands 8-bit RGB and 16-bit grey to RGBA", () => {
    const rgb = toImageData({ width: 2, height: 1, colors: 3, bits: 8, data: new Uint8Array([10, 20, 30, 40, 50, 60]) });
    expect(Array.from(rgb.data)).toEqual([10, 20, 30, 255, 40, 50, 60, 255]);
    const grey = toImageData({ width: 1, height: 1, colors: 1, bits: 16, data: new Uint16Array([0xabcd]) });
    expect(Array.from(grey.data)).toEqual([0xab, 0xab, 0xab, 255]);
  });

  it("rejects truncated data", () => {
    expect(() => toImageData({ width: 2, height: 2, colors: 3, bits: 8, data: new Uint8Array(5) })).toThrow();
  });
});

// --- Hồi quy từ kiểm thử trên RAW thật (Security & Testing sprint) ---

/** JPEG đầy đủ: SOI, [APP1 dài appLength], SOF0, SOS, dữ liệu nén, EOI. */
function realisticJpeg(width: number, height: number, appLength = 0): Uint8Array {
  const parts: number[] = [0xff, 0xd8];
  if (appLength > 0) {
    parts.push(0xff, 0xe1, appLength >> 8, appLength & 0xff, ...new Array(appLength - 2).fill(0x41));
  }
  parts.push(0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03,
    0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01);
  parts.push(0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00);
  // Dữ liệu nén có byte FF được "stuff" bằng 00 — không được nhầm là EOI.
  parts.push(0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56);
  parts.push(0xff, 0xd9);
  return new Uint8Array(parts);
}

describe("real-world RAW regressions", () => {
  it("RAF: finds a preview whose SOF sits after a full 64 KB APP1 (Fujifilm X-T3/X-T4)", async () => {
    const jpeg = realisticJpeg(4416, 2944, 65533);
    const header = new Uint8Array(160);
    header.set([..."FUJIFILMCCD-RAW "].map((c) => c.charCodeAt(0)));
    new DataView(header.buffer).setUint32(84, header.length);
    new DataView(header.buffer).setUint32(88, jpeg.length);
    const raf = new Blob([concat([header, jpeg]) as BlobPart]);
    const preview = await extractLargestEmbeddedPreview(raf);
    expect(preview).toMatchObject({ width: 4416, height: 2944 });
  });

  it("finds a preview stored in a maker note (Olympus ORF) by scanning for the JPEG", async () => {
    // TIFF tối thiểu (IFD0 rỗng) + JPEG không được thẻ chuẩn nào trỏ tới.
    const tiff = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    const jpeg = realisticJpeg(3200, 2400);
    const orf = new Blob([concat([tiff, new Uint8Array(500), jpeg, new Uint8Array(2000)]) as BlobPart]);
    const preview = await extractLargestEmbeddedPreview(orf);
    expect(preview).toMatchObject({ width: 3200, height: 2400 });
    const bytes = new Uint8Array(await preview!.blob.arrayBuffer());
    expect(bytes.length).toBe(jpeg.length);
    expect([bytes[bytes.length - 2], bytes[bytes.length - 1]]).toEqual([0xff, 0xd9]);
  });
});
