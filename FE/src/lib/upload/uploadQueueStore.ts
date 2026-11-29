// Sprint 3 — hàng đợi upload BỀN: ảnh chưa upload xong được ghi vào IndexedDB, đóng tab / trình
// duyệt treo / mất điện thì lần mở album sau vẫn tiếp tục được. Chỉ lưu được ảnh có thể mở lại
// mà không cần PTG chọn lại: ảnh từ trang Cull (có FileSystemFileHandle) và ảnh import từ
// Drive (chỉ cần id file). Ảnh chọn bằng hộp thoại file / giải nén từ ZIP không có handle nên
// không tự tiếp tục được sau khi tải lại trang.
// client_upload_id giữ nguyên -> BE nhận ra ảnh đã tạo (không upload trùng); file gốc tiếp tục
// đúng phiên resumable cũ.

import type { NormalizedFaceBox } from "../culling/types";

export interface PersistedUploadEntry {
  id: string;
  albumId: string;
  createdAt: number;
  source: "local" | "drive";
  name: string;
  size: number;
  handle?: FileSystemFileHandle;
  rawHandle?: FileSystemFileHandle;
  rootHandle?: FileSystemDirectoryHandle;
  driveFileId?: string;
  /** Đã tạo xong ảnh (preview) — lần sau chỉ còn upload file gốc. */
  photoId?: string;
  meta: {
    cameraOffsetSeconds?: number;
    sceneId?: string;
    burstClusterId?: string;
    isBestInCluster?: boolean;
    faceBoxes?: NormalizedFaceBox[];
    sharpnessScore?: number;
    eyeStatus?: "open" | "squint" | "closed";
    cullingFlag?: "green" | "yellow" | "red";
  };
}

const DB_NAME = "lensproof-upload";
const STORE = "entries";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" }).createIndex("albumId", "albumId");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await openDb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request ? request.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function putPersistedEntries(entries: PersistedUploadEntry[]): Promise<unknown> {
  if (entries.length === 0) return Promise.resolve();
  return run("readwrite", (store) => {
    for (const entry of entries) store.put(entry);
  });
}

export function deletePersistedEntry(id: string): Promise<unknown> {
  return run("readwrite", (store) => store.delete(id));
}

export async function listPersistedEntries(albumId: string): Promise<PersistedUploadEntry[]> {
  const rows = await run("readonly", (store) => store.index("albumId").getAll(albumId) as IDBRequest<PersistedUploadEntry[]>);
  return (rows ?? []).sort((a, b) => a.createdAt - b.createdAt);
}

export function clearPersistedEntries(albumId: string): Promise<unknown> {
  return listPersistedEntries(albumId).then((rows) =>
    run("readwrite", (store) => {
      for (const row of rows) store.delete(row.id);
    })
  );
}
