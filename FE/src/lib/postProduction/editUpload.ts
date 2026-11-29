// Sprint 5 — nộp các file hậu kỳ (PTG ở trang Hậu kỳ, editor ở cổng làm việc) lên BE thành
// phiên bản của ảnh gốc. Song song 2 file, tự thử lại lỗi tạm thời (giống hàng đợi upload).
import { api } from "../api";
import { readPhotoMetadata } from "../culling/exifMetadata";
import { classifyUploadError, retryDelayMs } from "../upload/uploadErrors";
import type { MatchMethod } from "./matchEdits";

export type EditMatchMethod = MatchMethod | "manual";

export interface EditUploadItem {
  file: File;
  photoId: string;
  matchMethod: EditMatchMethod;
  note?: string;
}

export type EditUploadState =
  | { status: "queued" }
  | { status: "uploading"; progress: number }
  | { status: "done"; duplicate: boolean; versionNumber: number }
  | { status: "error"; message: string };

const CONCURRENCY = 2;
const MAX_ATTEMPTS = 4;

/** Giờ chụp EXIF của file đã sửa (Lightroom/Photoshop giữ DateTimeOriginal khi xuất). */
export async function readCapturedAt(file: File): Promise<number | null> {
  try {
    return (await readPhotoMetadata(file)).capturedAtMs;
  } catch {
    return null;
  }
}

export function isJpegName(name: string): boolean {
  return /\.(jpe?g)$/i.test(name);
}

export async function uploadEditedFiles(
  items: EditUploadItem[],
  urlFor: (photoId: string) => string,
  onState: (index: number, state: EditUploadState) => void
): Promise<void> {
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      for (let attempt = 1; ; attempt += 1) {
        try {
          onState(index, { status: "uploading", progress: 0 });
          const form = new FormData();
          form.append("file", item.file, item.file.name);
          form.append("match_method", item.matchMethod);
          if (item.note) form.append("note", item.note);
          const { data } = await api.post<{ version: { version_number: number }; duplicate: boolean }>(urlFor(item.photoId), form, {
            onUploadProgress: (event) => {
              if (event.total) onState(index, { status: "uploading", progress: Math.round((event.loaded / event.total) * 100) });
            },
          });
          onState(index, { status: "done", duplicate: data.duplicate, versionNumber: data.version.version_number });
          break;
        } catch (err) {
          const failure = classifyUploadError(err, navigator.onLine);
          if (failure.action === "retry" && attempt < MAX_ATTEMPTS) {
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt, failure.retryAfterMs)));
            continue;
          }
          onState(index, { status: "error", message: failure.action === "retry" ? "Lỗi mạng, thử lại sau" : failure.message });
          break;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
}
