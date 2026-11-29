// Sprint 2 — lưu và khôi phục PHIÊN CULLING. Cull vài nghìn ảnh thường kéo dài nhiều giờ, lỡ
// đóng tab/trình duyệt treo là mất hết quyết định. Phiên được tự lưu (IndexedDB, ngay trên
// máy PTG — không gửi lên server) mỗi khi PTG đổi màu/sao/nhãn, kèm handle thư mục gốc để mở
// lại đúng thư mục mà không cần chọn lại.
//
// Kết quả phân tích AI (metrics, thumbnail) KHÔNG lưu — thumbnail/preview vài nghìn ảnh là
// hàng trăm MB. Khi khôi phục, ảnh được phân tích lại và quyết định đã lưu được áp đè lên
// gợi ý AI cho đúng những file KHÔNG đổi (cùng kích thước + thời gian sửa).

import type { CameraOffsets } from "../cameraSync";
import type { ColorLabel } from "./cullHistory";
import type { CullingFlag } from "./cullingFlag";

export interface SavedPhotoState {
  size: number;
  lastModified: number;
  decision: CullingFlag;
  /** PTG đã tự đổi màu (khác gợi ý AI lúc lưu). Ảnh chưa đổi thì khi khôi phục theo gợi ý AI
   * mới (preset có thể đã đổi), không bị "đóng băng" màu cũ. */
  overridden: boolean;
  rating: number;
  label: ColorLabel | null;
}

export interface SavedCullSession {
  /** `${albumId}::${folderName}` */
  key: string;
  albumId: string;
  folderName: string;
  savedAt: number;
  presetId: string;
  cameraOffsets: CameraOffsets;
  photos: Record<string, SavedPhotoState>;
  /** Ảnh đang xem gần nhất — mở lại đúng chỗ. */
  lastViewedPath: string | null;
  /** Handle thư mục gốc (Chromium lưu được handle vào IndexedDB). */
  rootHandle?: FileSystemDirectoryHandle;
}

export function sessionKey(albumId: string, folderName: string): string {
  return `${albumId}::${folderName}`;
}

/** Trạng thái đã lưu của 1 ảnh còn dùng được không: file không bị sửa/thay kể từ lúc lưu. */
export function savedStateFor(
  session: SavedCullSession | null,
  path: string,
  file: { size: number; lastModified: number }
): SavedPhotoState | null {
  const saved = session?.photos[path];
  if (!saved) return null;
  return saved.size === file.size && saved.lastModified === file.lastModified ? saved : null;
}

/** Số ảnh có thao tác thật của PTG (đổi màu, chấm sao, gắn nhãn) — hiện trên banner khôi phục. */
export function countTouchedPhotos(session: SavedCullSession): number {
  return Object.values(session.photos).filter(
    (photo) => photo.overridden || photo.rating > 0 || photo.label !== null
  ).length;
}

const DB_NAME = "lensproof-cull";
const STORE = "sessions";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "key" }).createIndex("albumId", "albumId");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function saveCullSession(session: SavedCullSession): Promise<unknown> {
  return withStore("readwrite", (store) => store.put(session));
}

export function loadCullSession(key: string): Promise<SavedCullSession | undefined> {
  return withStore("readonly", (store) => store.get(key) as IDBRequest<SavedCullSession | undefined>);
}

export async function listCullSessions(albumId: string): Promise<SavedCullSession[]> {
  const sessions = await withStore(
    "readonly",
    (store) => store.index("albumId").getAll(albumId) as IDBRequest<SavedCullSession[]>
  );
  return sessions.sort((a, b) => b.savedAt - a.savedAt);
}

export function deleteCullSession(key: string): Promise<unknown> {
  return withStore("readwrite", (store) => store.delete(key));
}
