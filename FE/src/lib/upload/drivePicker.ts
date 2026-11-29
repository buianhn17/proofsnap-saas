// Sprint 3 — Google Drive Import: mở Google Picker để PTG chọn ảnh có sẵn trên Drive.
// App chỉ có scope drive.file -> chỉ file PTG chọn trong Picker mới được cấp quyền cho app;
// BE sau đó tải về và tạo preview (POST /api/albums/:id/photos/import-drive).
//
// Lưu ý: trang Cull bật cross-origin isolation (COEP require-corp) — script apis.google.com
// không tải được trong tài liệu đó. Picker chỉ dùng ở trang album; điều hướng SPA từ trang
// Cull sang thì tải lại trang trước khi import (hàm này báo lỗi rõ ràng).

import { api } from "../api";

export interface PickedDriveFile {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number | null;
}

interface PickerConfig {
  access_token: string;
  api_key: string;
  app_id: string;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window {
    gapi?: any;
    google?: any;
  }
}

const GAPI_SRC = "https://apis.google.com/js/api.js";
let pickerReady: Promise<void> | null = null;

function loadPickerLibrary(): Promise<void> {
  if (window.crossOriginIsolated) {
    return Promise.reject(
      new Error("Trang đang ở chế độ cách ly (vừa mở từ trang Cull) — tải lại trang album rồi thử import lại.")
    );
  }
  pickerReady ??= new Promise<void>((resolve, reject) => {
    const onScript = () => window.gapi.load("picker", { callback: () => resolve(), onerror: () => reject(new Error("Không tải được Google Picker")) });
    if (window.gapi) return onScript();
    const script = document.createElement("script");
    script.src = GAPI_SRC;
    script.async = true;
    script.onload = onScript;
    script.onerror = () => {
      pickerReady = null;
      reject(new Error("Không tải được thư viện Google (kiểm tra mạng hoặc trình chặn quảng cáo)"));
    };
    document.head.appendChild(script);
  });
  return pickerReady;
}

/** Mở Picker; trả về danh sách file PTG chọn ([] nếu huỷ). */
export async function pickDriveImages(): Promise<PickedDriveFile[]> {
  const [{ data: config }] = await Promise.all([
    api.get<PickerConfig>("/api/drive/picker-token"),
    loadPickerLibrary(),
  ]);
  const picker = window.google.picker;
  return new Promise((resolve) => {
    const view = new picker.DocsView(picker.ViewId.DOCS_IMAGES)
      .setIncludeFolders(true)
      .setSelectFolderEnabled(false)
      .setMimeTypes("image/jpeg,image/png,image/webp,image/tiff");
    new picker.PickerBuilder()
      .addView(view)
      .enableFeature(picker.Feature.MULTISELECT_ENABLED)
      .setOAuthToken(config.access_token)
      .setDeveloperKey(config.api_key)
      .setAppId(config.app_id)
      .setLocale("vi")
      .setTitle("Chọn ảnh trên Google Drive để đưa vào album")
      .setCallback((data: any) => {
        if (data.action === picker.Action.PICKED) {
          resolve(
            (data.docs ?? []).map((doc: any) => ({
              id: doc.id,
              name: doc.name,
              mimeType: doc.mimeType,
              sizeBytes: Number.isFinite(Number(doc.sizeBytes)) ? Number(doc.sizeBytes) : null,
            }))
          );
        } else if (data.action === picker.Action.CANCEL) {
          resolve([]);
        }
      })
      .build()
      .setVisible(true);
  });
}
