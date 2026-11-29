// Security & Testing sprint — kiểm thử trên file RAW THẬT (CC0, raw.pixls.us — danh sách ở
// scripts/rawCorpus.json, tải bằng scripts/fetchRawCorpus.mjs). Chỉ chạy khi có RAW_CORPUS_DIR:
//   RAW_CORPUS_DIR=/đường/dẫn RAW_REPORT_PATH=raw-report.json npx vitest run rawCorpus
// Với mỗi máy ảnh: preview nhúng lớn nhất (JPEG hợp lệ), pipeline Cull có lấy được preview
// >= 1600px (đường nhanh, không phải giải mã RAW) không, EXIF (hãng, máy, giờ chụp, xoay), thời gian.
import { describe, expect, it } from "vitest";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import corpus from "../../../../scripts/rawCorpus.json";
import { extractEmbeddedPreview, extractLargestEmbeddedPreview } from "../embeddedPreview";
import { parseJpegHeader, parseMetadataFromHeader, readFileHeader } from "../exifMetadata";

const dir = process.env.RAW_CORPUS_DIR;
const PIPELINE_MIN_EDGE = 1600;

interface Row {
  file: string;
  format: string;
  camera: string;
  sizeMb: number;
  largestPreview: string | null;
  fastPathPreview: string | null;
  exifMake: string | null;
  exifModel: string | null;
  capturedAt: string | null;
  orientation: number;
  iso: number | null;
  lens: string | null;
  ms: number;
}

function fileNameOf(entry: { make: string; model: string; ext: string }) {
  return `${entry.make}_${entry.model}.${entry.ext}`.replace(/[^\w.-]+/g, "_");
}

const rows: Row[] = [];

describe.skipIf(!dir)("RAW thật (raw.pixls.us)", () => {
  for (const entry of corpus) {
    const name = fileNameOf(entry);
    it(`${entry.make} ${entry.model} (.${entry.ext})`, async () => {
      const path = join(dir!, name);
      const exists = await stat(path).then(() => true, () => false);
      if (!exists) return; // chưa tải file này — bỏ qua, báo cáo ghi thiếu
      const blob = new Blob([await readFile(path)]);
      const started = performance.now();
      const [largest, fast, header] = await Promise.all([
        extractLargestEmbeddedPreview(blob),
        extractEmbeddedPreview(blob, PIPELINE_MIN_EDGE),
        readFileHeader(blob),
      ]);
      const meta = parseMetadataFromHeader(header);
      const ms = Math.round(performance.now() - started);

      if (entry.embeddedJpeg) {
        // Preview nhúng phải là JPEG trọn vẹn: SOI ở đầu, EOI ở cuối, SOF đúng kích thước.
        expect(largest, "không tìm thấy preview nhúng nào").not.toBeNull();
        const all = new Uint8Array(await largest!.blob.arrayBuffer());
        expect([all[0], all[1]], "preview không bắt đầu bằng JPEG SOI").toEqual([0xff, 0xd8]);
        expect([all[all.length - 2], all[all.length - 1]], "preview không kết thúc bằng EOI").toEqual([0xff, 0xd9]);
        const sof = parseJpegHeader(new DataView(all.buffer), 0);
        expect(sof && Math.max(sof.width, sof.height)).toBe(Math.max(largest!.width, largest!.height));
      } else {
        // Định dạng chỉ có thumbnail RGB không nén (Hasselblad 3FR, Sigma fp DNG): đúng hành vi là
        // không trả JPEG nào -> pipeline Cull rơi về giải mã RAW đầy đủ bằng LibRaw trên trình duyệt.
        expect(largest).toBeNull();
      }

      expect(meta.cameraMake, "thiếu hãng máy trong EXIF").toBeTruthy();
      expect(meta.cameraModel, "thiếu đời máy trong EXIF").toBeTruthy();
      expect(meta.capturedAtMs, "thiếu giờ chụp").not.toBeNull();
      expect(meta.orientation).toBeGreaterThanOrEqual(1);

      rows.push({
        file: name,
        format: entry.ext.toUpperCase(),
        camera: `${entry.make} ${entry.model}`,
        sizeMb: entry.mb,
        largestPreview: largest ? `${largest.width}x${largest.height}` : null,
        fastPathPreview: fast ? `${fast.width}x${fast.height}` : entry.embeddedJpeg ? null : "LibRaw",
        exifMake: meta.cameraMake,
        exifModel: meta.cameraModel,
        capturedAt: meta.capturedAtMs ? new Date(meta.capturedAtMs).toISOString() : null,
        orientation: meta.orientation,
        iso: meta.iso,
        lens: meta.lensModel,
        ms,
      });
    });
  }

  it("ghi báo cáo", async () => {
    if (process.env.RAW_REPORT_PATH) {
      await writeFile(process.env.RAW_REPORT_PATH, JSON.stringify(rows, null, 2));
    }
    expect(rows.length).toBeGreaterThan(0);
  });
});
