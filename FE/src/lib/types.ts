export interface Album {
  id: string;
  photographer_id: string;
  name: string;
  drive_folder_id: string;
  pin_enabled: boolean;
  max_selectable_photos: number | null;
  selection_deadline: string | null;
  is_locked: boolean;
  watermark_enabled: boolean;
  compression_preset_id: number;
  download_zip_unlocked: boolean;
  zip_drive_file_id: string | null;
  is_minor_album: boolean;
  status: "active" | "archived";
  cover_photo_id: string | null;
  /** Sprint 3 — ngoài preview + thumbnail, lưu thêm file gốc JPG/RAW lên Drive. */
  storage_policy?: import("./storagePolicy").StoragePolicy;
  /** Sprint 4 — loại album + quyền khách ghi đè, chọn cá nhân/nhóm, lời chào. */
  album_type?: import("./clientAccess").AlbumType;
  client_permissions?: import("./clientAccess").PermissionOverrides;
  selection_mode?: "individual" | "group";
  welcome_message?: string | null;
  created_at: string;
  updated_at: string;
}

export interface Photo {
  id: string;
  album_id: string;
  scene_id: string | null;
  burst_cluster_id: string | null;
  drive_file_id: string;
  original_base_filename: string;
  width: number | null;
  height: number | null;
  file_size_bytes: number | null;
  captured_at: string | null;
  sharpness_score: number | null;
  eye_status: "open" | "squint" | "closed" | null;
  culling_flag: "green" | "yellow" | "red" | null;
  is_best_in_cluster: boolean;
  /** Embedding khuôn mặt cho AI Face Search được trích nền sau upload — 'pending' là chưa xong. */
  face_index_status?: "pending" | "done" | "failed" | "skipped";
  created_at: string;
  // ---- Image Engine (Sprint 1): original ở máy PTG, preview + thumbnail trên Drive ----
  /** Tên file gốc đầy đủ trên máy PTG (IMG_0001.CR3); null với ảnh upload trước Sprint 1. */
  original_filename?: string | null;
  /** Đuôi file gốc viết thường: cr3, nef, arw, raf, dng, jpg... */
  original_format?: string | null;
  original_size_bytes?: number | string | null;
  /** SHA-256 (hex) của file gốc. */
  original_checksum?: string | null;
  source_kind?: "jpeg" | "raw_preview" | "raw_decoded" | null;
  /** Tên duy nhất trong album — khác original_base_filename khi trùng tên ("IMG_0001 (2)"). */
  stored_base_filename?: string | null;
  thumbnail_drive_file_id?: string | null;
  /** Giờ chụp gốc theo đồng hồ máy; captured_at = giờ này + camera_time_offset_seconds. */
  exif_captured_at?: string | null;
  camera_time_offset_seconds?: number;
  camera_make?: string | null;
  camera_model?: string | null;
  camera_serial?: string | null;
  camera_key?: string;
  lens_model?: string | null;
  focal_length_mm?: number | null;
  f_number?: number | null;
  exposure_time_s?: number | null;
  iso?: number | null;
  // ---- Storage & Upload (Sprint 3) ----
  original_jpg_drive_file_id?: string | null;
  original_jpg_size_bytes?: number | string | null;
  raw_drive_file_id?: string | null;
  raw_filename?: string | null;
  raw_size_bytes?: number | string | null;
  import_source?: "upload" | "drive_import" | "zip";
  source_drive_file_id?: string | null;
}

/** 1 thân máy trong album — GET /api/albums/:id/cameras (đồng bộ giờ nhiều máy ảnh). */
export interface AlbumCamera {
  camera_key: string;
  camera_make: string | null;
  camera_model: string | null;
  camera_serial: string | null;
  photo_count: number;
  first_captured_at: string | null;
  last_captured_at: string | null;
  time_offset_seconds: number;
  has_mixed_offsets: boolean;
}

// ---- Admin: Bảng điều khiển, Khách hàng, Cài đặt (GET /api/dashboard, /api/clients, /api/settings)

export interface DashboardData {
  albums: { total: number; open: number; locked: number; archived: number };
  totals: {
    photos: number;
    clients: number;
    completed_clients: number;
    selections: number;
    pending_annotations: number;
    unpaid_clients: number;
  };
  upcoming_deadlines: {
    id: string;
    name: string;
    selection_deadline: string;
    max_selectable_photos: number | null;
    client_count: number;
    completed_count: number;
  }[];
  recent_activity: {
    kind: "completed" | "auto_locked" | "annotation" | "joined";
    at: string;
    client_name: string;
    client_id: string;
    album_id: string;
    album_name: string;
    detail: string | null;
  }[];
}

export type PaymentStatus = "unpaid" | "deposit" | "paid";

export interface AdminClient {
  id: string;
  album_id: string;
  album_name: string;
  max_selectable_photos: number | null;
  name: string;
  phone: string;
  payment_status: PaymentStatus;
  payment_note: string | null;
  payment_updated_at: string | null;
  created_at: string;
  completed_at: string | null;
  /** true: khách không tự bấm "Gửi lựa chọn" — hệ thống chốt khi album hết hạn. */
  auto_locked?: boolean;
  selected_count?: number;
  annotation_count?: number;
  pending_annotation_count?: number;
  last_activity_at?: string | null;
  selected_photos?: { id: string; original_base_filename: string }[];
}

export interface AlbumDefaults {
  default_compression_preset_id?: number;
  default_watermark_enabled?: boolean;
  default_max_selectable_photos?: number | null;
  default_deadline_days?: number | null;
}

export interface PhotographerSettings {
  id: string;
  email: string;
  display_name: string | null;
  settings: AlbumDefaults;
  drive_connected: boolean;
  created_at: string;
}
