// Crop theo hộp bao chuẩn hoá trên ảnh gốc để giữ chi tiết khi xem cận mặt.

import type { NormalizedFaceBox } from "./types";
import { isRawFileName } from "../photoFormats";
import { decodeRawImage, orientBitmap } from "../raw/decodeImage";
import { readPhotoMetadata } from "./exifMetadata";

const DEFAULT_MAX_OUTPUT_PX = 480;

/** Giải mã một lần cho tất cả khuôn mặt. Caller thu hồi các URL khi đóng ảnh. */
export async function cropFacesFromFile(
  file: File,
  boxes: NormalizedFaceBox[],
  signal: AbortSignal
): Promise<string[]> {
  // Ảnh RAW-only: preview nhúng lớn nhất đã xoay đúng chiều (cùng khung hình lúc dò mặt) —
  // không giải mã RAW chỉ để xem cận mặt.
  const bitmap = isRawFileName(file.name)
    ? orientBitmap(
        await decodeRawImage(file, await readPhotoMetadata(file), {
          minLongEdgePx: Number.MAX_SAFE_INTEGER,
          allowLibRaw: false,
        })
      )
    : await createImageBitmap(file);
  const urls: string[] = [];
  try {
    for (const box of boxes) {
      if (signal.aborted) break;
      urls.push(await cropFace(bitmap, box).catch(() => ""));
    }
    if (signal.aborted) {
      urls.filter(Boolean).forEach((url) => URL.revokeObjectURL(url));
      return [];
    }
    return urls;
  } finally {
    bitmap.close();
  }
}

async function cropFace(bitmap: ImageBitmap, box: NormalizedFaceBox): Promise<string> {
  const srcX = Math.round(box.x * bitmap.width);
  const srcY = Math.round(box.y * bitmap.height);
  const srcW = Math.max(1, Math.round(box.width * bitmap.width));
  const srcH = Math.max(1, Math.round(box.height * bitmap.height));

  const scale = Math.min(1, DEFAULT_MAX_OUTPUT_PX / Math.max(srcW, srcH));
  const outW = Math.max(1, Math.round(srcW * scale));
  const outH = Math.max(1, Math.round(srcH * scale));

  const canvas = new OffscreenCanvas(outW, outH);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Không tạo được canvas context để crop khuôn mặt");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, srcX, srcY, srcW, srcH, 0, 0, outW, outH);

  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  return URL.createObjectURL(blob);
}
