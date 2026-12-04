import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { api } from "../../lib/api";
import { getErrorMessage } from "../../lib/errors";
import { CameraIcon, CheckIcon, ClockIcon, HeartIcon, ImagesIcon, PlusIcon, SparklesIcon } from "../../components/Icons";
import SegmentedControl from "../../components/ios/SegmentedControl";
import ActionSheet from "../../components/ios/ActionSheet";
import { useClientSelection } from "../../contexts/clientSelection";
import { useClientAlbum } from "../../contexts/clientAlbum";
import PhotoAnnotationLightbox from "../../components/PhotoAnnotationLightbox";
import PhotoCompareView from "../../components/PhotoCompareView";
import BatchDownloadModal, {
  type DownloadQuality,
  type DownloadablePhoto,
} from "../../components/BatchDownloadModal";
import { isMobileDevice } from "../../lib/mobileDownloadService";
import { DOWNLOAD_KIND_LABEL, type DownloadKind } from "../../lib/clientAccess";

interface PublicPhoto {
  id: string;
  original_base_filename: string;
  width: number | null;
  height: number | null;
  created_at: string;
  // Bước 2.3 (nền) — null nếu ảnh không thuộc cụm burst nào (culling không gom được, hoặc
  // upload thủ công không qua AI Culling).
  burst_cluster_id: string | null;
  // true nếu đây là ảnh AI chọn làm đại diện tốt nhất trong cụm burst_cluster_id — chỉ có ý
  // nghĩa khi burst_cluster_id khác null.
  is_best_in_cluster: boolean;
  // L5 — khách hiện tại đã thả tim ảnh này chưa (BE trả kèm để giữ trạng thái khi tải lại trang).
  is_selected?: boolean;
  /** Sprint 4 — chọn theo nhóm: tên những người trong nhóm đã chọn ảnh này. */
  selected_by?: string[];
}

interface PhotoListResponse {
  photos: PublicPhoto[];
  selection?: {
    selected_count: number;
    max_selectable_photos: number | null;
    completed_at?: string | null;
    group?: { id: string; name: string };
  };
}

// Sprint 4 — mật độ lưới (khách chọn, nhớ trên máy): "large" ít cột ảnh to, "compact" nhiều cột
// để lướt nhanh album vài nghìn ảnh trên điện thoại.
type GridDensity = "large" | "compact";
const DENSITY_KEY = "lensproof.gallery.density";

function readDensity(): GridDensity {
  try {
    return localStorage.getItem(DENSITY_KEY) === "compact" ? "compact" : "large";
  } catch {
    return "large";
  }
}



type FilterKey = "all" | "suggested" | "bursts";

// GET /api/public/albums/:albumId/downloads — tập ảnh hoàn thiện (giống nội dung ZIP).
interface DownloadListResponse {
  mode: "per_photo" | "zip_only";
  photos: { id: string; filename: string }[];
}

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL;

function useColumnCount(containerWidth: number, density: GridDensity): number {
  const compact = density === "compact";
  if (containerWidth === 0) return compact ? 3 : 2;
  if (containerWidth < 640) return compact ? 3 : 2;
  if (containerWidth < 768) return compact ? 4 : 3;
  return compact ? 6 : 4;
}

function gapFor(density: GridDensity, containerWidth: number): number {
  if (density === "compact") return containerWidth < 640 ? 4 : 6;
  return containerWidth < 640 ? 8 : 12;
}

function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "vừa xong";
  if (minutes < 60) return `${minutes} phút trước`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} giờ trước`;
  const days = Math.floor(hours / 24);
  return `${days} ngày trước`;
}

export default function AlbumGalleryPage() {
  const { album, access, error: albumError, refetch } = useClientAlbum();
  const { permissions } = access;
  const canSelect = permissions.can_select;
  const {
    selected,
    selectedCount,
    maxSelectable,
    limitReached,
    completedAt,
    expired,
    hydrate,
    toggle: toggleHeart,
    complete,
    reopen,
  } = useClientSelection();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [searchParams] = useSearchParams();
  const showLikedOnly = canSelect && searchParams.get("view") === "liked";
  const [photos, setPhotos] = useState<PublicPhoto[]>([]);
  const [photosLoaded, setPhotosLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>("all");
  const [density, setDensity] = useState<GridDensity>(readDensity);
  const [groupName, setGroupName] = useState<string | null>(null);
  const [welcomeDismissed, setWelcomeDismissed] = useState(false);
  const [downloadMenuOpen, setDownloadMenuOpen] = useState(false);
  // Ảnh mở gần nhất trong lightbox — đóng lightbox thì cuộn lưới về đúng ảnh đó.
  const lastOpenedRef = useRef<string | null>(null);

  function changeDensity(next: GridDensity) {
    setDensity(next);
    try {
      localStorage.setItem(DENSITY_KEY, next);
    } catch {
      // Trình duyệt chặn localStorage — chỉ không nhớ lựa chọn.
    }
  }

  const [openPhotoId, setOpenPhotoId] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState(false);
  const [compareSelection, setCompareSelection] = useState<string[]>([]);

  const albumId = album?.id ?? null;

  // Tải ảnh hoàn thiện: PC giữ link ZIP như cũ; điện thoại mở BatchDownloadModal để lưu thẳng
  // vào Thư viện ảnh theo từng nhóm 10 ảnh.
  const isMobile = useMemo(() => isMobileDevice(), []);
  const [downloadList, setDownloadList] = useState<{ id: string; filename: string }[] | null>(
    null
  );
  const [downloadQuality, setDownloadQuality] = useState<DownloadQuality>("original");
  const [isLoadingDownloads, setIsLoadingDownloads] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const zipUrl = `${API_BASE_URL}/api/public/albums/${albumId}/download-zip`;

  const downloadablePhotos = useMemo<DownloadablePhoto[]>(
    () =>
      (downloadList ?? []).map((p) => ({
        id: p.id,
        filename: p.filename,
        url: `${API_BASE_URL}/api/public/albums/${albumId}/photos/${p.id}/download?quality=${downloadQuality}`,
      })),
    [downloadList, downloadQuality, albumId]
  );

  async function openMobileDownload() {
    if (!albumId) return;
    setIsLoadingDownloads(true);
    setDownloadError(null);
    try {
      const { data } = await api.get<DownloadListResponse>(
        `/api/public/albums/${albumId}/downloads`
      );
      if (data.mode === "zip_only") {
        // PTG đã upload ZIP hậu kỳ riêng — ảnh trong đó khác ảnh gốc, chỉ có thể tải ZIP.
        window.location.assign(zipUrl);
        return;
      }
      setDownloadList(data.photos);
    } catch (err) {
      setDownloadError(getErrorMessage(err, "Không lấy được danh sách ảnh để tải"));
    } finally {
      setIsLoadingDownloads(false);
    }
  }

  useEffect(() => {
    if (!albumId) return;
    const controller = new AbortController();
    api
      .get<PhotoListResponse>(`/api/public/albums/${albumId}/photos`, { signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        setPhotos(data.photos);
        setPhotosLoaded(true);
        setGroupName(data.selection?.group?.name ?? null);
        hydrate(
          data.photos.filter((p) => p.is_selected).map((p) => p.id),
          data.selection?.max_selectable_photos,
          data.selection?.completed_at
        );
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(getErrorMessage(err, "Không tải được danh sách ảnh"));
      });
    return () => controller.abort();
  }, [albumId, hydrate]);

  async function submitSelection() {
    setIsSubmitting(true);
    const ok = await complete();
    setIsSubmitting(false);
    if (ok) setConfirmOpen(false);
  }

  function handleCardClick(photo: PublicPhoto) {
    if (compareMode) {
      setCompareSelection((prev) => {
        if (prev.includes(photo.id)) return prev.filter((id) => id !== photo.id);
        if (prev.length >= 2) return prev;
        return [...prev, photo.id];
      });
      return;
    }
    lastOpenedRef.current = photo.id;
    setOpenPhotoId(photo.id);
  }

  const filteredPhotos = useMemo(() => {
    let result = photos;
    if (showLikedOnly) result = result.filter((p) => selected.has(p.id));
    if (filter === "suggested") result = result.filter((p) => p.is_best_in_cluster);
    if (filter === "bursts") result = result.filter((p) => p.burst_cluster_id !== null);
    return result;
  }, [photos, showLikedOnly, filter, selected]);

  // Sprint 4 — virtualize TOÀN BỘ danh sách theo hàng (bỏ lớp "tải thêm 24 ảnh" chồng lên
  // trước đây: vừa thừa vì lưới đã virtualize, vừa làm lightbox/cuộn tới ảnh ở xa bị hụt).
  const visiblePhotos = filteredPhotos;

  // Bước 2.4 — virtualize theo hàng (chỉ render vài hàng quanh viewport) để album vài nghìn
  // ảnh không mount toàn bộ <img> cùng lúc. useWindowVirtualizer dùng scroll của window nên
  // trải nghiệm cuộn trang không đổi so với lưới CSS thường trước đây.
  // Bước fix — div này chỉ mount SAU KHI ảnh tải xong (nhánh rỗng render trước đó không có
  // div để đo), nên dùng ref dạng callback thay vì useRef+effect deps rỗng: effect deps rỗng
  // chạy đúng 1 lần lúc mount, khi div còn chưa tồn tại, khiến ResizeObserver không bao giờ
  // được gắn và containerWidth mãi mãi bằng 0 (lưới ảnh kẹt ở fallback 2 cột).
  const [containerNode, setContainerNode] = useState<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  // Sprint 4 — vị trí lưới trong trang: lưới nằm dưới tiêu đề/bộ lọc vài trăm px, thiếu
  // scrollMargin thì virtualizer tính hàng đang hiện lệch đúng chừng đó (hàng đầu bị cắt/trắng).
  const [scrollMargin, setScrollMargin] = useState(0);

  useEffect(() => {
    if (!containerNode) return;
    const update = () => {
      setContainerWidth(containerNode.getBoundingClientRect().width);
      setScrollMargin(containerNode.getBoundingClientRect().top + window.scrollY);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(containerNode);
    // Nội dung phía trên lưới đổi cao (banner, lỗi...) cũng đẩy lưới xuống.
    if (containerNode.parentElement) observer.observe(containerNode.parentElement);
    return () => observer.disconnect();
  }, [containerNode]);

  const columns = useColumnCount(containerWidth, density);
  const gridGap = gapFor(density, containerWidth);
  const itemSize =
    containerWidth > 0 ? (containerWidth - gridGap * (columns - 1)) / columns : 0;
  const rowHeight = itemSize > 0 ? itemSize + gridGap : 160;
  const rowCount = Math.ceil(visiblePhotos.length / columns);

  const rowVirtualizer = useWindowVirtualizer({
    count: rowCount,
    estimateSize: () => rowHeight,
    overscan: 4,
    scrollMargin,
  });

  // Đổi số cột / bề rộng -> chiều cao hàng đổi: báo virtualizer đo lại.
  useEffect(() => {
    rowVirtualizer.measure();
  }, [rowHeight, columns, rowVirtualizer]);

  function closeLightbox() {
    setOpenPhotoId(null);
    const id = lastOpenedRef.current;
    const index = id ? visiblePhotos.findIndex((p) => p.id === id) : -1;
    if (index >= 0) rowVirtualizer.scrollToIndex(Math.floor(index / columns), { align: "auto" });
  }

  // Sprint 4 — loại file khách được tải (ngoài "ảnh hoàn thiện" giữ nguyên luồng cũ).
  const extraDownloadKinds = (["preview", "jpg", "raw"] as DownloadKind[]).filter((kind) => permissions.downloads[kind]);

  const compareTargets = useMemo(
    () => photos.filter((p) => compareSelection.includes(p.id)),
    [photos, compareSelection]
  );

  const lastUpdatedAt = useMemo(() => {
    if (photos.length === 0) return null;
    return photos.reduce(
      (latest, p) => (new Date(p.created_at) > new Date(latest) ? p.created_at : latest),
      photos[0].created_at
    );
  }, [photos]);

  if (error || albumError) {
    return (
      <div role="alert" className="rounded-xl border border-rose-500/30 bg-rose-950/50 px-4 py-3 text-sm text-rose-200">
        {error || albumError}
      </div>
    );
  }

  if (!album || !photosLoaded) {
    return <GallerySkeleton />;
  }

  const selectionLabel =
    maxSelectable !== null ? `${selectedCount} / ${maxSelectable} ảnh` : `${selectedCount} ảnh`;
  const selectionProgress = maxSelectable === null ? 0 :
    maxSelectable === 0 ? 1 : Math.min(1, selectedCount / maxSelectable);
  const completedText = completedAt
    ? new Date(completedAt).toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "short" })
    : null;

  return (
    <div>
      {/* Tiêu đề lớn kiểu iOS */}
      <h1 className="text-balance text-[28px] font-bold leading-tight tracking-tight text-white sm:text-3xl">
        {showLikedOnly ? "Ảnh đã chọn" : album.name}
      </h1>
      <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm tabular-nums text-zinc-400">
        <span className="inline-flex items-center gap-1.5">
          <CameraIcon size={14} className="text-zinc-500" />
          {photos.length} ảnh
        </span>
        {lastUpdatedAt && (
          <span className="inline-flex items-center gap-1.5">
            <ClockIcon size={14} className="text-zinc-500" />
            Cập nhật {formatRelativeTime(lastUpdatedAt)}
          </span>
        )}
        {showLikedOnly && <span className="truncate text-zinc-500">{album.name}</span>}
      </p>

      {access.identity_verified === false && (
        <div role="status" className="mt-4 rounded-2xl border border-amber-500/30 bg-amber-950/40 p-4 text-sm text-amber-100">
          <p className="font-semibold">Bạn đang xem ở chế độ chỉ xem</p>
          <p className="mt-1 text-pretty text-amber-200/80">
            Số điện thoại này đã được dùng để chọn ảnh trên một thiết bị khác. Để bảo vệ lựa chọn của bạn, thiết bị này
            chỉ xem được ảnh. Hãy mở album trên thiết bị cũ, dùng link mời cá nhân, hoặc nhờ nhiếp ảnh gia “cho phép thiết bị mới”.
          </p>
        </div>
      )}

      {album.welcome_message && !welcomeDismissed && !showLikedOnly && (
        <div className="mt-4 flex items-start justify-between gap-3 rounded-2xl border border-white/10 bg-zinc-900/60 p-4 text-sm text-zinc-300">
          <p className="whitespace-pre-line text-pretty">{album.welcome_message}</p>
          <button
            type="button"
            onClick={() => setWelcomeDismissed(true)}
            aria-label="Ẩn lời chào"
            className="flex size-9 shrink-0 items-center justify-center rounded-lg text-zinc-500 hover:bg-white/10 hover:text-white"
          >
            ✕
          </button>
        </div>
      )}

      {canSelect && completedAt && (
        <div
          role="status"
          className="mt-4 flex flex-col gap-3 rounded-2xl border border-emerald-500/25 bg-emerald-950/40 p-4 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-3">
            <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-emerald-950">
              <CheckIcon size={16} />
            </span>
            <div>
              <p className="font-semibold text-emerald-100">Đã gửi lựa chọn cho nhiếp ảnh gia</p>
              <p className="mt-0.5 text-pretty text-sm text-emerald-200/80">
                {selectedCount} ảnh · lúc {completedText}. Nhiếp ảnh gia sẽ hậu kỳ theo lựa chọn và ghi chú của bạn.
              </p>
            </div>
          </div>
          {!expired && (
            <button
              type="button"
              onClick={() => void reopen()}
              className="h-11 shrink-0 rounded-xl border border-emerald-400/30 px-4 text-sm font-semibold text-emerald-100 transition-colors hover:bg-emerald-900/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400 sm:h-10"
            >
              Mở lại để chỉnh sửa
            </button>
          )}
        </div>
      )}

      <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <SegmentedControl<FilterKey>
          label="Lọc ảnh"
          value={filter}
          onChange={setFilter}
          className="sm:max-w-md"
          segments={[
            { value: "all", label: "Tất cả" },
            { value: "suggested", label: "Gợi ý AI" },
            { value: "bursts", label: "Ảnh giống" },
          ]}
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            aria-pressed={compareMode}
            onClick={() => {
              setCompareMode((prev) => !prev);
              setCompareSelection([]);
            }}
            className={`h-10 flex-1 rounded-[10px] px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 sm:flex-none ${
              compareMode ? "bg-indigo-500 text-white" : "bg-white/[0.08] text-zinc-100 hover:bg-white/[0.12]"
            }`}
          >
            {compareMode ? "Thoát so sánh" : "So sánh 2 ảnh"}
          </button>
          {extraDownloadKinds.length > 0 && (
            <div className="relative flex-1 sm:flex-none">
              <button
                type="button"
                aria-expanded={downloadMenuOpen}
                onClick={() => setDownloadMenuOpen((open) => !open)}
                className="h-10 w-full rounded-[10px] bg-sky-500/15 px-3 text-sm font-medium text-sky-300 transition-colors hover:bg-sky-500/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
              >
                Tải ảnh ▾
              </button>
              {downloadMenuOpen && (
                <div className="absolute right-0 z-40 mt-1 w-64 overflow-hidden rounded-xl border border-white/10 bg-zinc-900 shadow-2xl">
                  {extraDownloadKinds.map((kind) => (
                    <a
                      key={kind}
                      href={`${API_BASE_URL}/api/public/albums/${albumId}/files-zip?kind=${kind}`}
                      onClick={() => setDownloadMenuOpen(false)}
                      className="flex min-h-11 items-center justify-between px-3 text-sm text-zinc-100 hover:bg-white/5"
                    >
                      <span>{DOWNLOAD_KIND_LABEL[kind]} (.zip)</span>
                    </a>
                  ))}
                  <p className="border-t border-white/10 px-3 py-2 text-xs text-zinc-500">
                    {permissions.downloads.scope === "all" ? "Toàn bộ album" : "Chỉ ảnh bạn đã chọn"}
                  </p>
                </div>
              )}
            </div>
          )}
          <SegmentedControl<GridDensity>
            label="Kích thước ảnh"
            value={density}
            onChange={changeDensity}
            segments={[
              { value: "large", label: "Lớn" },
              { value: "compact", label: "Nhỏ" },
            ]}
          />
          {completedAt && (
            <button type="button" onClick={() => void refetch()}
              className="min-h-10 rounded-lg border border-white/15 px-3 text-sm text-zinc-100 hover:bg-white/10">
              Kiểm tra quyền tải ảnh
            </button>
          )}
          {permissions.downloads.final &&
            (isMobile ? (
              <button
                type="button"
                onClick={openMobileDownload}
                disabled={isLoadingDownloads}
                className="h-10 flex-1 rounded-[10px] bg-emerald-500/15 px-3 text-sm font-medium text-emerald-300 transition-colors hover:bg-emerald-500/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400 disabled:opacity-60 sm:flex-none"
              >
                {isLoadingDownloads ? "Đang lấy danh sách…" : "Lưu ảnh hoàn thiện"}
              </button>
            ) : (
              <a
                href={zipUrl}
                className="inline-flex h-10 items-center rounded-[10px] bg-emerald-500/15 px-3 text-sm font-medium text-emerald-300 transition-colors hover:bg-emerald-500/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-400"
              >
                Tải ZIP ảnh hoàn thiện
              </a>
            ))}
        </div>
      </div>
      {downloadError && (
        <p role="alert" className="mt-2 text-sm text-rose-300">
          {downloadError}
        </p>
      )}

      {compareMode && compareSelection.length < 2 && (
        <p className="mt-3 rounded-lg border border-white/10 bg-zinc-900 px-3 py-2 text-sm text-zinc-400">
          Chọn 2 ảnh ({compareSelection.length}/2 đã chọn) — công cụ so sánh sẽ tự mở khi chọn đủ 2 ảnh.
        </p>
      )}

      {filteredPhotos.length === 0 ? (
        <EmptyGallery liked={showLikedOnly} filtered={filter !== "all"} hasPhotos={photos.length > 0} />
      ) : (
        <>
          <div
            ref={setContainerNode}
            className="relative mt-6"
            style={{ height: rowVirtualizer.getTotalSize() }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const rowPhotos = visiblePhotos.slice(
                virtualRow.index * columns,
                virtualRow.index * columns + columns
              );
              return (
                <div
                  key={virtualRow.key}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: virtualRow.size,
                    transform: `translateY(${virtualRow.start - rowVirtualizer.options.scrollMargin}px)`,
                    gap: gridGap,
                  }}
                  className="flex"
                >
                  {rowPhotos.map((photo) => {
                    const isPhotoSelected = selected.has(photo.id);
                    const heartLocked = Boolean(completedAt) || (!isPhotoSelected && limitReached);
                    const inCompare = compareSelection.includes(photo.id);
                    return (
                      <div
                        key={photo.id}
                        style={{ width: itemSize || undefined, aspectRatio: "1 / 1" }}
                        className={`group relative shrink-0 overflow-hidden rounded-lg border bg-zinc-900 ${
                          isPhotoSelected ? "border-rose-400/70" : "border-white/10"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={(event) => {
                            event.currentTarget.focus({ preventScroll: true });
                            handleCardClick(photo);
                          }}
                          aria-label={
                            compareMode
                              ? `${inCompare ? "Bỏ" : "Chọn"} ảnh ${photo.original_base_filename} để so sánh`
                              : `Xem ảnh ${photo.original_base_filename}`
                          }
                          className="block size-full focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-indigo-400"
                        >
                          <img
                            src={`${API_BASE_URL}/api/public/albums/${albumId}/photos/${photo.id}/view?size=thumb`}
                            alt=""
                            loading="lazy"
                            decoding="async"
                            width={320}
                            height={320}
                            className="size-full object-cover transition-transform duration-300 motion-safe:group-hover:scale-[1.02]"
                          />
                        </button>

                        {photo.burst_cluster_id &&
                          (photo.is_best_in_cluster ? (
                            <span className="pointer-events-none absolute left-2 top-2 inline-flex items-center gap-1 rounded bg-amber-400/95 px-1.5 py-0.5 text-[11px] font-semibold text-amber-950">
                              <SparklesIcon size={10} />
                              Gợi ý
                            </span>
                          ) : (
                            <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-zinc-100">
                              Cụm ảnh giống
                            </span>
                          ))}

                        {photo.selected_by && photo.selected_by.length > 0 && density === "large" && (
                          <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-gradient-to-t from-black/80 to-transparent px-2 pb-1.5 pt-4 text-[11px] font-medium text-rose-100">
                            ♥ {photo.selected_by.join(", ")}
                          </span>
                        )}

                        {compareMode ? (
                          <span
                            aria-hidden="true"
                            className={`pointer-events-none absolute right-2 top-2 flex size-9 items-center justify-center rounded-full shadow ${
                              inCompare ? "bg-indigo-500 text-white" : "bg-black/60 text-zinc-100"
                            }`}
                          >
                            {inCompare ? <CheckIcon size={16} /> : <PlusIcon size={16} />}
                          </span>
                        ) : !canSelect ? null : (
                          <button
                            type="button"
                            onClick={() => toggleHeart(photo.id)}
                            disabled={expired || heartLocked}
                            aria-pressed={isPhotoSelected}
                            aria-label={
                              isPhotoSelected
                                ? `Bỏ chọn ảnh ${photo.original_base_filename}`
                                : `Chọn ảnh ${photo.original_base_filename}`
                            }
                            title={
                              expired
                                ? "Đã hết hạn chọn ảnh"
                                : completedAt
                                  ? "Đã gửi lựa chọn — mở lại để thay đổi"
                                  : heartLocked
                                  ? `Đã chọn đủ ${maxSelectable} ảnh`
                                  : isPhotoSelected
                                    ? "Bỏ chọn"
                                    : "Thả tim"
                            }
                            className={`absolute right-1.5 top-1.5 flex size-11 items-center justify-center rounded-full shadow transition-[transform,background-color] active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-40 md:size-10 ${
                              isPhotoSelected
                                ? "bg-rose-500 text-white hover:bg-rose-400"
                                : "bg-black/55 text-zinc-100 hover:bg-black/75"
                            }`}
                          >
                            <HeartIcon size={18} fill={isPhotoSelected ? "currentColor" : "none"} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>

        </>
      )}

      {openPhotoId && albumId && (
        <PhotoAnnotationLightbox
          albumId={albumId}
          photoId={openPhotoId}
          photoName={photos.find((p) => p.id === openPhotoId)?.original_base_filename ?? ""}
          albumName={album.name}
          currentIndex={filteredPhotos.findIndex((p) => p.id === openPhotoId)}
          totalCount={filteredPhotos.length}
          onNavigate={(direction) => {
            const idx = filteredPhotos.findIndex((p) => p.id === openPhotoId);
            const next = filteredPhotos[idx + direction];
            if (next) {
              lastOpenedRef.current = next.id;
              setOpenPhotoId(next.id);
            }
          }}
          isSelected={canSelect ? selected.has(openPhotoId) : undefined}
          onToggleSelect={canSelect ? () => toggleHeart(openPhotoId) : undefined}
          selectionSummary={{ selectedCount, maxSelectable }}
          readOnly={Boolean(completedAt)}
          commentsDisabled={!permissions.can_comment}
          onClose={closeLightbox}
        />
      )}

      {downloadList !== null && (
        <BatchDownloadModal
          // Đổi chất lượng -> remount, bắt đầu lại từ nhóm 1 với URL ảnh mới.
          key={downloadQuality}
          isOpen
          onClose={() => setDownloadList(null)}
          selectedPhotos={downloadablePhotos}
          quality={downloadQuality}
          onQualityChange={setDownloadQuality}
          zipFallbackUrl={zipUrl}
        />
      )}

      {compareSelection.length === 2 && compareTargets.length === 2 && albumId && (
        <PhotoCompareView
          albumId={albumId}
          left={compareTargets[0]}
          right={compareTargets[1]}
          isSelected={(id) => selected.has(id)}
          onToggleSelect={canSelect ? toggleHeart : undefined}
          selectionDisabled={(id) => expired || Boolean(completedAt) || (!selected.has(id) && limitReached)}
          onClose={() => {
            setCompareMode(false);
            setCompareSelection([]);
          }}
        />
      )}

      {/* Thanh hành động đáy: mobile nằm ngay trên thanh tab, desktop là thanh nổi giữa màn hình. */}
      {canSelect && (
      <div data-fixed-bar className="fixed inset-x-0 bottom-[calc(3.25rem+env(safe-area-inset-bottom))] z-30 px-3 pb-2 md:bottom-5 md:px-6 md:pb-0">
        <div className="mx-auto flex max-w-xl items-center gap-3 rounded-2xl border border-white/10 bg-zinc-900/85 p-2 pl-4 shadow-2xl shadow-black/50 backdrop-blur-xl backdrop-saturate-150">
          <div className="min-w-0 flex-1" aria-live="polite">
            <p className="flex items-center gap-1.5 text-sm font-semibold tabular-nums text-zinc-100">
              <HeartIcon size={15} className="text-rose-400" fill="currentColor" />
              {groupName ? `Nhóm ${groupName} · ` : ""}Đã chọn {selectionLabel}
            </p>
            {maxSelectable !== null ? (
              <div
                className="mt-1.5 h-1 w-full max-w-[12rem] overflow-hidden rounded-full bg-white/10"
                role="progressbar"
                aria-label="Tiến độ chọn ảnh"
                aria-valuemin={0}
                aria-valuemax={Math.max(1, maxSelectable)}
                aria-valuenow={Math.min(selectedCount, maxSelectable)}
                aria-valuetext={selectionLabel}
              >
                <div
                  className={`h-full rounded-full transition-[width] duration-300 ${limitReached ? "bg-amber-400" : "bg-rose-400"}`}
                  style={{ width: `${selectionProgress * 100}%` }}
                />
              </div>
            ) : (
              <p className="mt-0.5 truncate text-xs text-zinc-500">Không giới hạn số ảnh</p>
            )}
            {limitReached && !completedAt && (
              <p className="mt-1 text-xs text-amber-200">
                {maxSelectable === 0 ? "Album chưa cho chọn ảnh." : "Bỏ chọn một ảnh để chọn ảnh khác."}
              </p>
            )}
          </div>
          {completedAt ? (
            <span className="inline-flex h-11 shrink-0 items-center gap-1.5 rounded-xl bg-emerald-500/15 px-3 text-sm font-semibold text-emerald-300">
              <CheckIcon size={16} /> Đã gửi
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmOpen(true)}
              disabled={expired || selectedCount === 0}
              className="h-11 shrink-0 rounded-xl bg-[var(--brand,#6366f1)] px-4 text-sm font-semibold text-white shadow-lg shadow-black/25 transition-[background-color,transform] hover:bg-indigo-400 active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-300 disabled:bg-zinc-700 disabled:text-zinc-400 disabled:shadow-none"
            >
              Gửi lựa chọn
            </button>
          )}
        </div>
      </div>
      )}

      <ActionSheet
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={`Gửi ${selectedCount} ảnh đã chọn cho nhiếp ảnh gia?`}
        message={
          <>
            Sau khi gửi, bạn không thể thả tim hay thêm ghi chú. Bạn vẫn có thể{" "}
            <strong className="font-semibold text-zinc-300">mở lại để chỉnh sửa</strong> trước hạn chót.
            {maxSelectable !== null && selectedCount < maxSelectable && (
              <> Bạn mới chọn {selectedCount}/{maxSelectable} ảnh.</>
            )}
          </>
        }
        actions={[
          {
            label: isSubmitting ? "Đang gửi…" : "Gửi lựa chọn",
            tone: "primary",
            disabled: isSubmitting,
            onSelect: () => void submitSelection(),
          },
        ]}
      />
    </div>
  );
}

function GallerySkeleton() {
  return (
    <div aria-busy="true" aria-label="Đang tải album">
      <div className="h-8 w-2/3 max-w-sm animate-pulse rounded-lg bg-white/10" />
      <div className="mt-3 h-4 w-full max-w-lg animate-pulse rounded bg-white/5" />
      <div className="mt-6 h-24 animate-pulse rounded-2xl bg-white/5" />
      <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
        {Array.from({ length: 8 }, (_, i) => (
          <div key={i} className="aspect-square animate-pulse rounded-lg bg-white/5" />
        ))}
      </div>
    </div>
  );
}

function EmptyGallery({ liked, filtered, hasPhotos }: { liked: boolean; filtered: boolean; hasPhotos: boolean }) {
  const title = liked
    ? "Bạn chưa thả tim ảnh nào"
    : filtered && hasPhotos
      ? "Không có ảnh khớp bộ lọc"
      : "Album chưa có ảnh";
  const hint = liked
    ? "Bấm biểu tượng trái tim trên ảnh để chọn ảnh bạn muốn nhiếp ảnh gia hoàn thiện."
    : filtered && hasPhotos
      ? "Thử chọn “Tất cả ảnh” để xem toàn bộ album."
      : "Nhiếp ảnh gia đang tải ảnh lên — hãy quay lại sau ít phút.";
  return (
    <div className="mt-6 flex flex-col items-center rounded-2xl border border-dashed border-white/10 px-6 py-14 text-center">
      <span className="flex size-12 items-center justify-center rounded-full bg-white/5 text-zinc-400">
        {liked ? <HeartIcon size={22} /> : <ImagesIcon size={22} />}
      </span>
      <p className="mt-4 text-base font-semibold text-zinc-100">{title}</p>
      <p className="mt-1 max-w-sm text-pretty text-sm text-zinc-400">{hint}</p>
    </div>
  );
}
