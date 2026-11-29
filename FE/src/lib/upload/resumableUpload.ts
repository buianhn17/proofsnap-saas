// Sprint 3 — upload RESUMABLE file gốc (JPG/RAW) theo storage_policy của album. Gửi từng chunk
// (mặc định 8 MiB, bội số 256 KiB theo yêu cầu của Drive) qua BE. Lỗi giữa chừng: lần thử sau
// gọi lại POST /originals -> BE trả đúng phiên cũ kèm số byte Drive đã nhận -> gửi tiếp từ đó.

import axios from "axios";
import { api } from "../api";

export type OriginalKind = "jpg" | "raw";

export interface OriginalSession {
  id: string | null;
  status: "active" | "completed" | "aborted";
  total_bytes: number;
  received_bytes: number;
  chunk_bytes?: number;
}

const CHUNK_ALIGNMENT = 256 * 1024;
const DEFAULT_CHUNK = 8 * 1024 * 1024;
/** Phiên Drive hết hạn (410) thì tạo phiên mới — tối đa chừng này lần trong 1 lượt. */
const MAX_SESSION_RESTARTS = 2;

export interface UploadOriginalOptions {
  albumId: string;
  photoId: string;
  kind: OriginalKind;
  file: File;
  signal?: AbortSignal;
  onProgress?: (sentBytes: number, totalBytes: number) => void;
}

function alignedChunkSize(size: number | undefined): number {
  const raw = size && size > 0 ? size : DEFAULT_CHUNK;
  return Math.max(CHUNK_ALIGNMENT, Math.floor(raw / CHUNK_ALIGNMENT) * CHUNK_ALIGNMENT);
}

async function openSession(options: UploadOriginalOptions): Promise<OriginalSession> {
  const { data } = await api.post<{ session: OriginalSession }>(
    `/api/albums/${options.albumId}/photos/${options.photoId}/originals`,
    { kind: options.kind, filename: options.file.name, size_bytes: options.file.size },
    { signal: options.signal }
  );
  return data.session;
}

/** Upload (hoặc tiếp tục upload) 1 file gốc. Ném lỗi để hàng đợi tự thử lại. */
export async function uploadOriginal(options: UploadOriginalOptions): Promise<void> {
  const { file, signal, onProgress } = options;
  let session = await openSession(options);
  let restarts = 0;
  const chunkSize = alignedChunkSize(session.chunk_bytes);

  while (session.status !== "completed") {
    if (session.status === "aborted" || !session.id) {
      if (restarts >= MAX_SESSION_RESTARTS) throw new Error("Không tạo được phiên upload file gốc");
      restarts += 1;
      session = await openSession(options);
      continue;
    }
    const start = session.received_bytes;
    onProgress?.(start, file.size);
    const end = Math.min(file.size, start + chunkSize);
    try {
      const { data } = await api.put<{ session: OriginalSession }>(
        `/api/upload-sessions/${session.id}`,
        file.slice(start, end),
        {
          signal,
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Range": `bytes ${start}-${end - 1}/${file.size}`,
          },
          onUploadProgress: (event) => onProgress?.(start + (event.loaded ?? 0), file.size),
        }
      );
      session = data.session;
    } catch (err) {
      if (axios.isAxiosError(err) && err.response?.status === 409 && err.response.data?.session) {
        // Lệch vị trí: BE đã hỏi Drive, gửi tiếp từ đúng byte.
        session = err.response.data.session as OriginalSession;
        continue;
      }
      if (axios.isAxiosError(err) && err.response?.status === 410) {
        session = { ...session, status: "aborted" };
        continue;
      }
      throw err;
    }
  }
  onProgress?.(file.size, file.size);
}
