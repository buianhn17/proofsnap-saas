// Thu nhỏ + xoay ảnh theo EXIF Orientation trên OffscreenCanvas. Tách khỏi cullingPipeline.ts
// để uploadPrep.worker.ts / lib/raw/decodeImage.ts dùng được mà không kéo theo MediaPipe.

/**
 * Vẽ lại ảnh đã decode vào canvas nhỏ hơn (giữ tỉ lệ khung), đồng thời xoay/lật theo EXIF
 * Orientation (1-8) nếu cần — dùng cho preview nhúng trong RAW, vốn là JPEG trần không mang
 * Orientation nên trình duyệt không tự xoay. Phép biến đổi theo bảng chuẩn EXIF (giống
 * blueimp-load-image). Orientation 1 (mặc định) = chỉ thu nhỏ.
 */
export function scaledCanvas(
  source: CanvasImageSource & { width: number; height: number },
  maxEdgePx: number,
  orientation = 1
): { canvas: OffscreenCanvas; width: number; height: number } {
  const longEdge = Math.max(source.width, source.height);
  const scale = Math.min(1, maxEdgePx / longEdge);
  const drawWidth = Math.max(1, Math.round(source.width * scale));
  const drawHeight = Math.max(1, Math.round(source.height * scale));
  const swapsAxes = orientation >= 5 && orientation <= 8;
  const width = swapsAxes ? drawHeight : drawWidth;
  const height = swapsAxes ? drawWidth : drawHeight;

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Không tạo được canvas context");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  switch (orientation) {
    case 2: ctx.transform(-1, 0, 0, 1, drawWidth, 0); break;
    case 3: ctx.transform(-1, 0, 0, -1, drawWidth, drawHeight); break;
    case 4: ctx.transform(1, 0, 0, -1, 0, drawHeight); break;
    case 5: ctx.transform(0, 1, 1, 0, 0, 0); break;
    case 6: ctx.transform(0, 1, -1, 0, drawHeight, 0); break;
    case 7: ctx.transform(0, -1, -1, 0, drawHeight, drawWidth); break;
    case 8: ctx.transform(0, -1, 1, 0, 0, drawWidth); break;
  }
  ctx.drawImage(source, 0, 0, drawWidth, drawHeight);
  return { canvas, width, height };
}
