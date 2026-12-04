import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { isAxiosError } from "axios";
import { getErrorMessage } from "../lib/errors";
import { api } from "../lib/api";

import { ClientAlbumContext, type PublicAlbum } from "./clientAlbum";
import { LEGACY_ACCESS, type ClientAccess } from "../lib/clientAccess";

interface AlbumResponse {
  album: PublicAlbum;
  server_time: string;
  completion: { completed_at: string } | null;
  access?: ClientAccess;
}

export function ClientAlbumProvider({ children }: { children: ReactNode }) {
  const { albumId } = useParams<{ albumId: string }>();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const request = useRef<AbortController | null>(null);
  const loaded = useRef(false);
  const [album, setAlbum] = useState<PublicAlbum | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [completedAt, setCompletedAt] = useState<string | null>(null);
  const [access, setAccess] = useState<ClientAccess>(LEGACY_ACCESS);

  // Tải album rồi áp vào state. Gọi được từ effect (lần đầu) lẫn từ sự kiện (refetch) — mọi
  // setState đều nằm sau await, không chạy đồng bộ trong effect.
  const load = useCallback(
    () => {
      if (!albumId) return Promise.resolve();
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const isCancelled = () => controller.signal.aborted;
      return api
        .get<AlbumResponse>(`/api/public/albums/${albumId}`, { signal: controller.signal })
        .then(({ data }) => {
          if (isCancelled()) return;
          setError(null);
          loaded.current = true;
          setAlbum(data.album);
          const nextAccess = data.access ?? LEGACY_ACCESS;
          // Security sprint — thiết bị chưa xác thực danh tính: chỉ xem, không chọn/ghi chú.
          setAccess(
            nextAccess.identity_verified === false
              ? { ...nextAccess, permissions: { ...nextAccess.permissions, can_select: false, can_comment: false } }
              : nextAccess
          );
          setCompletedAt(data.completion?.completed_at ?? null);
          setServerOffsetMs(Date.parse(data.server_time) - Date.now());
        })
        .catch((err) => {
          if (isCancelled()) return;
          if (isAxiosError(err) && (err.response?.status === 401 || err.response?.status === 403)) {
            // Sprint 4 — link mời bị thu hồi: báo rõ ở trang vào album.
            const code = err.response?.data?.error;
            const reason = code === "INVITE_REVOKED" ? "?revoked=1" : code === "PIN_CHANGED" ? "?pin_changed=1" : "";
            navigate(`/a/${albumId}${reason}`, { replace: true });
            return;
          }
          if (!loaded.current) setError(getErrorMessage(err, "Không tải được album"));
        })
        .finally(() => {
          if (!isCancelled()) setIsLoading(false);
        });
    },
    [albumId, navigate]
  );

  const refetch = load;

  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load, pathname]);

  useEffect(() => {
    const refreshVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", refreshVisible);
    return () => document.removeEventListener("visibilitychange", refreshVisible);
  }, [load]);

  return (
    <ClientAlbumContext.Provider value={{ album, completedAt, isLoading, error, serverOffsetMs, refetch, access }}>
      {children}
    </ClientAlbumContext.Provider>
  );
}
