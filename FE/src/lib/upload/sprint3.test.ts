import { describe, expect, it } from "vitest";
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios";
import { classifyUploadError, MAX_ATTEMPTS, retryDelayMs } from "./uploadErrors";
import { extractZipEntry, pairZipPhotos, readZipEntries } from "./zipReader";
import { originalsFor, pairSelectedFiles } from "./queueFiles";
import { estimatePreviewBytes, formatBytes, policyStoresJpg, policyStoresRaw } from "../storagePolicy";

// --- Lỗi upload ---

function axiosError(status: number | null, data: unknown = {}, headers: Record<string, string> = {}): AxiosError {
  const config = { headers: new AxiosHeaders() } as InternalAxiosRequestConfig;
  if (status === null) return new AxiosError("Network Error", "ERR_NETWORK", config);
  return new AxiosError("Request failed", "ERR_BAD_RESPONSE", config, null, {
    status,
    statusText: "",
    headers,
    config,
    data,
  });
}

describe("classifyUploadError", () => {
  it("pauses the whole queue when Drive is full or access is revoked", () => {
    expect(classifyUploadError(axiosError(507, { error: "DRIVE_QUOTA_EXCEEDED" }))).toMatchObject({
      action: "pause",
      reason: "quota",
    });
    expect(classifyUploadError(axiosError(424, { error: "DRIVE_AUTH_REVOKED" }))).toMatchObject({
      action: "pause",
      reason: "auth",
    });
  });

  it("pauses when the browser is offline", () => {
    expect(classifyUploadError(axiosError(null), false)).toMatchObject({ action: "pause", reason: "offline" });
  });

  it("retries network errors, 5xx and rate limits, honouring Retry-After", () => {
    expect(classifyUploadError(axiosError(null))).toMatchObject({ action: "retry", code: "NETWORK" });
    expect(classifyUploadError(axiosError(503, { error: "DRIVE_UNAVAILABLE" }))).toMatchObject({ action: "retry" });
    expect(classifyUploadError(axiosError(429, { error: "DRIVE_RATE_LIMITED" }, { "retry-after": "12" }))).toEqual({
      action: "retry",
      code: "DRIVE_RATE_LIMITED",
      retryAfterMs: 12_000,
    });
  });

  it("fails a single photo on data errors", () => {
    expect(classifyUploadError(axiosError(415, { error: "UNSUPPORTED_IMPORT_FORMAT", message: "Không hỗ trợ" }))).toEqual({
      action: "fail",
      code: "UNSUPPORTED_IMPORT_FORMAT",
      message: "Không hỗ trợ",
    });
  });
});

describe("retryDelayMs", () => {
  const midJitter = () => 0.5;
  it("backs off exponentially up to 2 minutes", () => {
    expect(retryDelayMs(1, null, midJitter)).toBe(2_000);
    expect(retryDelayMs(3, null, midJitter)).toBe(8_000);
    expect(retryDelayMs(20, null, midJitter)).toBe(120_000);
  });
  it("never waits less than Retry-After", () => {
    expect(retryDelayMs(1, 30_000, midJitter)).toBe(30_000);
  });
  it("jitters within ±25%", () => {
    expect(retryDelayMs(2, null, () => 0)).toBe(3_000);
    expect(retryDelayMs(2, null, () => 1)).toBe(5_000);
    expect(MAX_ATTEMPTS).toBeGreaterThan(3);
  });
});

// --- ZIP ---

interface TestEntry {
  name: string;
  data: Uint8Array;
  deflate?: boolean;
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** ZIP tối giản (không CRC — trình đọc không kiểm CRC). zip64: thêm bản ghi ZIP64 EOCD. */
async function buildZip(entries: TestEntry[], { zip64 = false } = {}): Promise<Blob> {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const enc = new TextEncoder();
  for (const entry of entries) {
    const name = enc.encode(entry.name);
    const payload = entry.deflate ? await deflateRaw(entry.data) : entry.data;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(8, entry.deflate ? 8 : 0, true);
    local.setUint32(18, payload.length, true);
    local.setUint32(22, entry.data.length, true);
    local.setUint16(26, name.length, true);
    parts.push(new Uint8Array(local.buffer), name, payload);

    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(10, entry.deflate ? 8 : 0, true);
    cd.setUint16(12, 0, true);
    cd.setUint16(14, (46 << 9) | (1 << 5) | 1, true);
    cd.setUint32(20, payload.length, true);
    cd.setUint32(24, entry.data.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + payload.length;
  }
  const cdSize = central.reduce((sum, part) => sum + part.length, 0);
  const tail: Uint8Array[] = [];
  if (zip64) {
    const z = new DataView(new ArrayBuffer(56));
    z.setUint32(0, 0x06064b50, true);
    z.setBigUint64(4, 44n, true);
    z.setBigUint64(24, BigInt(entries.length), true);
    z.setBigUint64(32, BigInt(entries.length), true);
    z.setBigUint64(40, BigInt(cdSize), true);
    z.setBigUint64(48, BigInt(offset), true);
    const locator = new DataView(new ArrayBuffer(20));
    locator.setUint32(0, 0x07064b50, true);
    locator.setBigUint64(8, BigInt(offset + cdSize), true);
    locator.setUint32(16, 1, true);
    tail.push(new Uint8Array(z.buffer), new Uint8Array(locator.buffer));
  }
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, zip64 ? 0xffff : entries.length, true);
  eocd.setUint16(10, zip64 ? 0xffff : entries.length, true);
  eocd.setUint32(12, zip64 ? 0xffffffff : cdSize, true);
  eocd.setUint32(16, zip64 ? 0xffffffff : offset, true);
  return new Blob([...parts, ...central, ...tail, new Uint8Array(eocd.buffer)] as BlobPart[]);
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe("zipReader", () => {
  const entries: TestEntry[] = [
    { name: "Buổi sáng/IMG_0001.JPG", data: bytes("jpeg-1 ".repeat(200)), deflate: true },
    { name: "Buổi sáng/IMG_0001.CR3", data: bytes("raw-1") },
    { name: "Buổi sáng/IMG_0002.NEF", data: bytes("raw-only") },
    { name: "__MACOSX/Buổi sáng/._IMG_0001.JPG", data: bytes("junk") },
    { name: "notes.txt", data: bytes("hello") },
    { name: "Buổi sáng/", data: new Uint8Array() },
  ];

  it("lists entries, decodes UTF-8 names and pairs RAW+JPG", async () => {
    const zip = await buildZip(entries);
    const list = await readZipEntries(zip);
    expect(list.map((e) => e.name)).toContain("Buổi sáng/IMG_0001.JPG");
    const { items, skipped } = pairZipPhotos(list);
    expect(skipped).toBe(1);
    expect(items.map((item) => [item.primary.name, item.raw?.name ?? null])).toEqual([
      ["Buổi sáng/IMG_0001.JPG", "Buổi sáng/IMG_0001.CR3"],
      ["Buổi sáng/IMG_0002.NEF", null],
    ]);
  });

  it("extracts stored and deflated entries", async () => {
    const zip = await buildZip(entries);
    const list = await readZipEntries(zip);
    const jpg = await extractZipEntry(zip, list[0]);
    expect(jpg.name).toBe("IMG_0001.JPG");
    expect(jpg.type).toBe("image/jpeg");
    expect(await jpg.text()).toBe("jpeg-1 ".repeat(200));
    expect(await (await extractZipEntry(zip, list[1])).text()).toBe("raw-1");
  });

  it("reads ZIP64 archives", async () => {
    const zip = await buildZip(entries.slice(0, 2), { zip64: true });
    const list = await readZipEntries(zip);
    expect(list).toHaveLength(2);
    expect(await (await extractZipEntry(zip, list[1])).text()).toBe("raw-1");
  });

  it("rejects non-zip files", async () => {
    await expect(readZipEntries(new Blob([bytes("not a zip")]))).rejects.toThrow(/ZIP/);
  });
});

// --- Ghép file + chính sách lưu trữ ---

describe("queue files and storage policy", () => {
  const file = (name: string, size = 10) => new File([new Uint8Array(size)], name);

  it("pairs JPG + RAW picked together", () => {
    const items = pairSelectedFiles([file("A.JPG"), file("a.cr3"), file("B.NEF"), file("notes.txt")]);
    expect(items.map((i) => [i.file.name, i.rawFile?.name ?? null])).toEqual([
      ["A.JPG", "a.cr3"],
      ["B.NEF", null],
    ]);
  });

  it("uploads originals according to the album policy", () => {
    const pair = { file: file("A.JPG"), rawFile: file("A.CR3") };
    expect(originalsFor(pair, "preview_only")).toEqual([]);
    expect(originalsFor(pair, "preview_jpg").map((o) => o.kind)).toEqual(["jpg"]);
    expect(originalsFor(pair, "preview_jpg_raw").map((o) => o.file.name)).toEqual(["A.JPG", "A.CR3"]);
    expect(originalsFor({ file: file("B.NEF") }, "preview_raw").map((o) => o.file.name)).toEqual(["B.NEF"]);
    expect(originalsFor({ file: file("B.NEF") }, "preview_jpg")).toEqual([]);
    expect(policyStoresJpg(undefined)).toBe(false);
    expect(policyStoresRaw("preview_raw")).toBe(true);
  });

  it("formats sizes and estimates previews", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(15 * 1024 ** 3)).toBe("15.0 GB");
    expect(formatBytes(null)).toBe("—");
    const big = estimatePreviewBytes(3840, 92);
    const small = estimatePreviewBytes(1280, 60);
    expect(big).toBeGreaterThan(small);
    expect(small).toBeGreaterThan(60_000);
  });
});
