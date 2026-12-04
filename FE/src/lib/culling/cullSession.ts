// Sprint 2 — lưu và khôi phục PHIÊN CULLING. Cull vài nghìn ảnh thường kéo dài nhiều giờ, lỡ
// đóng tab/trình duyệt treo là mất hết quyết định. Phiên được tự lưu (IndexedDB, ngay trên
// máy PTG — không gửi lên server) mỗi khi PTG đổi màu/sao/nhãn, kèm handle thư mục gốc để mở
// lại đúng thư mục mà không cần chọn lại.
//
import type { WorkerItemResult } from "./cullingWorkerProtocol";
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
const ANALYSIS_STORE = "analysis";
const ANALYSIS_VERSION = 1;

function fileStamp(file: File | null): string | null {
  return file && JSON.stringify([file.name, file.size, file.lastModified]);
}

interface SavedAnalysis {
  sessionKey: string;
  path: string;
  version: number;
  primary: string | null;
  raw: string | null;
  result: WorkerItemResult;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "key" }).createIndex("albumId", "albumId");
      }
      if (!db.objectStoreNames.contains(ANALYSIS_STORE)) {
        db.createObjectStore(ANALYSIS_STORE, { keyPath: ["sessionKey", "path"] })
          .createIndex("sessionKey", "sessionKey");
      }
    };
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Một tab khác đang giữ phiên bản cũ của kho phiên culling."));
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) {
        db.close();
        return;
      }
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
  storeName = STORE
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const request = run(tx.objectStore(storeName));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function saveCullSession(session: SavedCullSession): Promise<SavedCullSession> {
  try {
    await withStore("readwrite", (store) => store.put(session));
    return session;
  } catch (err) {
    if (!session.rootHandle || !(err instanceof DOMException) || err.name !== "DataCloneError") throw err;
    const { rootHandle: _rootHandle, ...portableSession } = session;
    await withStore("readwrite", (store) => store.put(portableSession));
    return portableSession;
  }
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

export async function deleteCullSession(key: string): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE, ANALYSIS_STORE], "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.objectStore(STORE).delete(key);
      const request = tx.objectStore(ANALYSIS_STORE).index("sessionKey").openCursor(key);
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
    });
  } finally {
    db.close();
  }
}

export function saveCullAnalysis(
  key: string, path: string, file: File, raw: File | null, result: WorkerItemResult
): Promise<unknown> {
  const entry: SavedAnalysis = {
    sessionKey: key, path, version: ANALYSIS_VERSION, primary: fileStamp(file), raw: fileStamp(raw), result,
  };
  return withStore("readwrite", (store) => store.put(entry), ANALYSIS_STORE);
}

export async function loadCullAnalysis(key: string) {
  const entries = await withStore(
    "readonly",
    (store) => store.index("sessionKey").getAll(key) as IDBRequest<SavedAnalysis[]>,
    ANALYSIS_STORE
  );
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  return (path: string, file: File, raw: File | null): WorkerItemResult | undefined => {
    const entry = byPath.get(path);
    if (entry?.version === ANALYSIS_VERSION &&
        entry.primary === fileStamp(file) && entry.raw === fileStamp(raw)) return entry.result;
  };
}
