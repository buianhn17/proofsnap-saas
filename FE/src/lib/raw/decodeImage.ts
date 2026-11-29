// Lấy ảnh hiển thị được từ 1 file RAW, theo thứ tự rẻ -> đắt (Sprint 1 – Image Engine):
//   1. Preview JPEG máy ảnh nhúng sẵn trong RAW, đủ lớn (đọc vài trăm KB - vài MB tại đúng
//      offset, không đọc cả file).
//   2. Giải mã RAW bằng LibRaw WASM (libRawDecoder.ts) khi không có preview đủ lớn.
//   3. Preview nhúng lớn nhất có được dù nhỏ hơn mong muốn — khi LibRaw không giải mã được
//      (định dạng nén lạ, hết bộ nhớ). Ảnh vẫn dùng được, chỉ kém nét hơn.
// Dùng chung cho phân tích Cull (cullingPipeline.ts) và chuẩn bị upload (uploadPrep.worker.ts).

import { extractEmbeddedPreview, extractLargestEmbeddedPreview, type EmbeddedPreview } from "../culling/embeddedPreview";
import type { PhotoMetadata } from "../culling/exifMetadata";
import { scaledCanvas } from "../culling/scaledCanvas";
import { decodeRawWithLibRaw } from "./libRawDecoder";

/** Ảnh preview/thumbnail tạo từ đâu — lưu lên BE (photos.source_kind) để biết chất lượng nguồn. */
export type SourceKind = "jpeg" | "raw_preview" | "raw_decoded";

export interface DecodedRawImage {
  bitmap: ImageBitmap;
  /** Orientation EXIF còn phải tự áp khi vẽ (1 = bitmap đã đúng chiều). */
  pendingOrientation: number;
  sourceKind: SourceKind;
}

export interface DecodeRawOptions {
  /** Cạnh dài mong muốn của ảnh nguồn. */
  minLongEdgePx: number;
  /** false: bỏ qua bước LibRaw (chậm) — dùng khi chỉ cần ảnh "đủ xem", VD dò lại mặt nhỏ. */
  allowLibRaw?: boolean;
}

// Đủ nhỏ để giải mã nửa kích thước: cảm biến >= 16MP cho ra >= 2400px ở chế độ half-size.
const HALF_SIZE_MAX_EDGE_PX = 2000;

async function fromPreview(preview: EmbeddedPreview, metadata: PhotoMetadata): Promise<DecodedRawImage> {
  return {
    bitmap: await createImageBitmap(preview.blob),
    // Preview có EXIF riêng -> trình duyệt tự xoay; không thì xoay theo Orientation của RAW.
    pendingOrientation: preview.hasOwnExif ? 1 : metadata.orientation,
    sourceKind: "raw_preview",
  };
}

export async function decodeRawImage(
  file: Blob,
  metadata: PhotoMetadata,
  options: DecodeRawOptions
): Promise<DecodedRawImage> {
  const preview = await extractEmbeddedPreview(file, options.minLongEdgePx);
  if (preview) {
    try {
      return await fromPreview(preview, metadata);
    } catch {
      // Preview hỏng — thử các bước sau.
    }
  }

  let libRawError: unknown = null;
  if (options.allowLibRaw !== false) {
    try {
      const halfSize = options.minLongEdgePx <= HALF_SIZE_MAX_EDGE_PX;
      let bitmap = await decodeRawWithLibRaw(file, { halfSize });
      if (halfSize && Math.max(bitmap.width, bitmap.height) < options.minLongEdgePx) {
        // Một số RAW đã giảm độ phân giải ngay trong máy, nên half-size có thể quá nhỏ.
        try {
          const fullSize = await decodeRawWithLibRaw(file, { halfSize: false });
          bitmap.close();
          bitmap = fullSize;
        } catch {
          // Giữ bản half-size đã đọc thành công nếu máy thiếu bộ nhớ khi decode full-size.
        }
      }
      return { bitmap, pendingOrientation: 1, sourceKind: "raw_decoded" };
    } catch (err) {
      libRawError = err;
      console.warn("Không giải mã được RAW bằng LibRaw, dùng preview nhúng:", err);
    }
  }

  const largest = await extractLargestEmbeddedPreview(file);
  if (largest) {
    try {
      return await fromPreview(largest, metadata);
    } catch {
      // rơi xuống lỗi bên dưới
    }
  }
  const reason = libRawError instanceof Error ? ` (${libRawError.message})` : "";
  throw new Error(`Không đọc được ảnh từ file RAW này${reason}`);
}

/** Bitmap đã xoay đúng chiều (vẽ lại nếu còn Orientation chờ áp). Giải phóng bitmap đầu vào. */
export function orientBitmap(decoded: { bitmap: ImageBitmap; pendingOrientation: number }): ImageBitmap {
  if (decoded.pendingOrientation === 1) return decoded.bitmap;
  const { bitmap } = decoded;
  const { canvas } = scaledCanvas(bitmap, Math.max(bitmap.width, bitmap.height), decoded.pendingOrientation);
  bitmap.close();
  return canvas.transferToImageBitmap();
}
