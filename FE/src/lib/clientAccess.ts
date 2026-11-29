// Sprint 4 — quyền của khách trên Client Portal (BE: src/services/clientPermissions.js) và
// branding của nhiếp ảnh gia.
import { useEffect, useState } from "react";
import { api } from "./api";

export type AlbumType = "proofing" | "delivery" | "event";
export type DownloadKind = "preview" | "jpg" | "raw";

interface ClientPermissions {
  can_select: boolean;
  can_comment: boolean;
  can_face_search: boolean;
  /** Quyền tìm khuôn mặt PTG cấu hình (chưa tính chặn album vị thành niên). */
  face_search_configured?: boolean;
  download_preview: boolean;
  download_jpg: boolean;
  download_raw: boolean;
  download_final: boolean;
  download_scope: "selected" | "all";
  downloads: {
    unlocked: boolean;
    preview: boolean;
    jpg: boolean;
    raw: boolean;
    final: boolean;
    scope: "selected" | "all";
  };
}

export interface ClientAccess {
  permissions: ClientPermissions;
  album_type: AlbumType;
  selection_mode: "individual" | "group";
  group: { id: string; name: string } | null;
  invite: { label: string } | null;
  /** Security sprint — false: SĐT này đã gắn với thiết bị khác, thiết bị này chỉ được xem. */
  identity_verified?: boolean;
}

/** Quyền khi BE cũ chưa trả `access` — giữ đúng hành vi trước Sprint 4. */
export const LEGACY_ACCESS: ClientAccess = {
  album_type: "proofing",
  selection_mode: "individual",
  group: null,
  invite: null,
  permissions: {
    can_select: true,
    can_comment: true,
    can_face_search: true,
    download_preview: false,
    download_jpg: false,
    download_raw: false,
    download_final: true,
    download_scope: "selected",
    downloads: { unlocked: false, preview: false, jpg: false, raw: false, final: true, scope: "selected" },
  },
};

export const ALBUM_TYPE_LABEL: Record<AlbumType, string> = {
  proofing: "Chọn ảnh",
  delivery: "Giao ảnh",
  event: "Sự kiện",
};

export const DOWNLOAD_KIND_LABEL: Record<DownloadKind, string> = {
  preview: "Ảnh xem (JPG nén)",
  jpg: "JPG gốc",
  raw: "RAW",
};

export interface AlbumBranding {
  album_id: string;
  album_name: string;
  brand_name: string | null;
  accent_color: string | null;
  website: string | null;
  contact_phone: string | null;
  welcome_message: string | null;
  hide_platform: boolean;
  logo_url: string | null;
}

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "";
const brandingCache = new Map<string, Promise<AlbumBranding | null>>();

function fetchAlbumBranding(albumId: string): Promise<AlbumBranding | null> {
  let promise = brandingCache.get(albumId);
  if (!promise) {
    promise = api
      .get<{ branding: AlbumBranding | null }>(`/api/public/albums/${albumId}/branding`)
      .then(({ data }) => data.branding)
      .catch(() => null);
    brandingCache.set(albumId, promise);
  }
  return promise;
}

/** Branding của album (công khai, có cache theo album). */
export function useAlbumBranding(albumId: string | undefined): AlbumBranding | null {
  const [state, setState] = useState<{ id: string; branding: AlbumBranding | null } | null>(null);
  useEffect(() => {
    if (!albumId) return;
    let cancelled = false;
    void fetchAlbumBranding(albumId).then((branding) => {
      if (!cancelled) setState({ id: albumId, branding });
    });
    return () => {
      cancelled = true;
    };
  }, [albumId]);
  return state && state.id === albumId ? state.branding : null;
}

export function brandingLogoSrc(branding: AlbumBranding | null): string | null {
  return branding?.logo_url ? `${API_BASE_URL}${branding.logo_url}` : null;
}

/** Màu nhấn của PTG thành CSS variable (--brand), dùng cho nút chính trên Client Portal. */
export function brandStyle(branding: AlbumBranding | null): React.CSSProperties | undefined {
  if (!branding?.accent_color) return undefined;
  return { ["--brand" as string]: branding.accent_color } as React.CSSProperties;
}

// --- Phía PTG: cấu hình quyền (khớp BE src/services/clientPermissions.js) ---

export type PermissionKey =
  | "can_select"
  | "can_comment"
  | "can_face_search"
  | "download_preview"
  | "download_jpg"
  | "download_raw"
  | "download_final";

export type PermissionOverrides = Partial<Record<PermissionKey, boolean>> & { download_scope?: "selected" | "all" };

export const PERMISSION_LABEL: Record<PermissionKey, string> = {
  can_select: "Chọn ảnh (thả tim)",
  can_comment: "Ghi chú chỉnh sửa",
  can_face_search: "Tìm ảnh bằng khuôn mặt",
  download_preview: "Tải ảnh xem (JPG nén)",
  download_jpg: "Tải JPG gốc",
  download_raw: "Tải RAW",
  download_final: "Tải ảnh hoàn thiện",
};

export const TYPE_DEFAULTS: Record<AlbumType, Required<PermissionOverrides>> = {
  proofing: {
    can_select: true,
    can_comment: true,
    can_face_search: true,
    download_preview: false,
    download_jpg: false,
    download_raw: false,
    download_final: true,
    download_scope: "selected",
  },
  delivery: {
    can_select: false,
    can_comment: false,
    can_face_search: true,
    download_preview: true,
    download_jpg: true,
    download_raw: false,
    download_final: true,
    download_scope: "all",
  },
  event: {
    can_select: true,
    can_comment: false,
    can_face_search: true,
    download_preview: true,
    download_jpg: false,
    download_raw: false,
    download_final: false,
    download_scope: "all",
  },
};

export const ALBUM_TYPE_DESCRIPTION: Record<AlbumType, string> = {
  proofing: "Khách chọn ảnh + ghi chú để bạn hậu kỳ; tải ảnh hoàn thiện của ảnh đã chọn.",
  delivery: "Giao ảnh đã xong: khách xem và tải toàn bộ, không chọn nữa.",
  event: "Nhiều khách, tìm ảnh của mình bằng khuôn mặt, tải bản xem.",
};

/** Bỏ các key trùng với giá trị mặc định của tầng dưới (lưu gọn, đổi loại album vẫn đúng). */
export function compactOverrides(overrides: PermissionOverrides, base: PermissionOverrides): PermissionOverrides {
  const result: PermissionOverrides = {};
  for (const [key, value] of Object.entries(overrides) as [keyof PermissionOverrides, unknown][]) {
    if (value === undefined || value === null) continue;
    if (base[key] === value) continue;
    (result as Record<string, unknown>)[key] = value;
  }
  return result;
}
