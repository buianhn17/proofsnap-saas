import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { api } from "../lib/api";
import { getErrorMessage } from "../lib/errors";
import type { CompressionPreset } from "../lib/compressionPresets";
import type { Photo } from "../lib/types";
import type { NormalizedFaceBox } from "../lib/culling/types";
import { PREPARE_CONCURRENCY, prepareUpload } from "../lib/upload/uploadPrepClient";
import { ACCEPT_ATTRIBUTE, baseNameOf, isJpegFileName, isRawFileName } from "../lib/photoFormats";
import { originalsFor, pairSelectedFiles } from "../lib/upload/queueFiles";
import type { PreparedUpload } from "../lib/upload/uploadPrepProtocol";
import {
  classifyUploadError,
  MAX_ATTEMPTS,
  PAUSE_MESSAGE,
  retryDelayMs,
} from "../lib/upload/uploadErrors";
import { uploadOriginal, type OriginalKind } from "../lib/upload/resumableUpload";
import { extractZipEntry, pairZipPhotos, readZipEntries, type ZipEntry } from "../lib/upload/zipReader";
import { pickDriveImages } from "../lib/upload/drivePicker";
import {
  clearPersistedEntries,
  deletePersistedEntry,
  listPersistedEntries,
  putPersistedEntries,
  type PersistedUploadEntry,
} from "../lib/upload/uploadQueueStore";
import {
  estimatePreviewBytes,
  formatBytes,
  policyStoresJpg,
  policyStoresRaw,
  type StoragePolicy,
} from "../lib/storagePolicy";

// Bước 2.3 (nền) — mở rộng từ File[] thuần sang mang theo scene_id/burst_cluster_id/
// is_best_in_cluster (map từ id tạm client-side sang UUID thật đã tạo qua POST
// /albums/:albumId/scenes và /burst-clusters trước khi tới đây — xem
// AlbumCullPage.tsx#handleContinueToUpload). Chọn file thủ công qua input vẫn hoạt động,
// chỉ là không có scene/burst nào đi kèm.
export interface UploadQueueItem {
  /** File GỐC trên máy PTG: JPG, hoặc RAW với ảnh RAW-only. Không bao giờ bị sửa — đọc ra để
   * tạo preview + thumbnail, tính checksum, và upload nguyên bản nếu storage_policy yêu cầu. */
  file: File;
  /** Sprint 3 — RAW cùng cặp khi `file` là JPG (upload nếu album lưu RAW). */
  rawFile?: File;
  /** Sprint 3 — handle để tiếp tục upload sau khi tải lại trang (ảnh từ trang Cull). */
  handle?: FileSystemFileHandle;
  rawHandle?: FileSystemFileHandle;
  rootHandle?: FileSystemDirectoryHandle;
  /** Độ lệch giờ của máy chụp ảnh này (giây), PTG đặt ở trang Cull — xem cameraSync.ts. */
  cameraOffsetSeconds?: number;
  sceneId?: string;
  burstClusterId?: string;
  isBestInCluster?: boolean;
  /** Từ trang Cull: hộp khuôn mặt AI đã dò trên chính ảnh này (DetectedFace.box) — bước
   * chuẩn bị upload dùng luôn để cắt khuôn mặt cho Face Search, không phải dò lại. */
  faceBoxes?: NormalizedFaceBox[];
  /** 0-100 — độ nét (burstScoring.ts) mà trang Cull đã chấm. */
  sharpnessScore?: number;
  eyeStatus?: "open" | "squint" | "closed";
  cullingFlag?: "green" | "yellow" | "red";
}

export interface PhotoUploadPanelHandle {
  /** Mở hộp thoại chọn file hệ thống (dùng cho nút "Tải ảnh lên" ở header). */
  openFileDialog: () => void;
  /** Thêm file vào hàng đợi upload (dùng cho kéo-thả trực tiếp vào lưới ảnh). */
  enqueueFiles: (files: FileList | File[]) => void;
  /** Sprint 3 — chọn file .zip, giải nén ngay trên trình duyệt rồi upload từng ảnh. */
  openZipDialog: () => void;
  /** Sprint 3 — mở Google Picker, import ảnh có sẵn trên Drive. */
  importFromDrive: () => void;
}

interface PhotoUploadPanelProps {
  albumId: string;
  preset: CompressionPreset;
  /** Sprint 3 — album lưu thêm JPG gốc / RAW lên Drive hay không. */
  storagePolicy?: StoragePolicy;
  onUploaded: (photo: Photo) => void;
  /** Bước 1.6 — danh sách ảnh "giữ" từ trang duyệt culling, tự động đưa vào hàng đợi
   * upload ngay khi panel này mount (ví dụ sau khi điều hướng từ AlbumCullPage về). */
  initialItems?: UploadQueueItem[];
}

type Source =
  | { type: "local"; item: UploadQueueItem }
  | { type: "zip"; zip: File; primary: ZipEntry; raw: ZipEntry | null }
  | { type: "drive"; driveFileId: string };

// queued -> preparing (giải nén ZIP / nén + cắt khuôn mặt) -> queued -> uploading -> processing
// (đã gửi hết, chờ server đẩy lên Drive) -> [originals: file gốc resumable] -> done | error.
type EntryStatus = "queued" | "preparing" | "uploading" | "processing" | "originals" | "done" | "error" | "cancelled";

interface UploadEntry {
  /** Gửi lên BE làm client_upload_id — giữ nguyên qua các lần thử lại (kể cả sau khi tải lại
   * trang) để BE nhận ra request lặp và không tạo ảnh trùng. */
  id: string;
  source: Source;
  name: string;
  size: number;
  status: EntryStatus;
  progress: number;
  attempts: number;
  retryAt?: number;
  error?: string;
  prepared?: PreparedUpload;
  checksum?: string;
  outcome?: "duplicate" | "renamed";
  storedName?: string;
  /** Ảnh đã tạo trên BE (preview xong) — còn lại là file gốc. */
  photoId?: string;
  /** File gốc còn phải upload, theo storage_policy. */
  pendingOriginals?: OriginalKind[];
  abort?: AbortController;
  persisted: boolean;
  /** false: lỗi không thể thử lại (file trên máy không còn mở được). */
  canRetry?: boolean;
}

type PauseState = { reason: "quota" | "auth" | "offline" | "manual"; message: string } | null;

// Upload song song: đủ lấp đường truyền, chừa kết nối cho các request khác của trang (trình
// duyệt chỉ mở ~6 kết nối tới cùng 1 server).
const UPLOAD_CONCURRENCY = 3;
// Vẽ lại danh sách tối đa ~5 lần/giây — mỗi file báo tiến độ nhiều lần/giây.
const RENDER_THROTTLE_MS = 200;
const LIST_LIMIT = 60;
const QUOTA_CACHE_MS = 60_000;

const ACTIVE_STATUSES: EntryStatus[] = ["queued", "preparing", "uploading", "processing", "originals"];
const BUSY_STATUSES: EntryStatus[] = ["uploading", "processing", "originals"];

const STATUS_LABEL: Record<EntryStatus, string> = {
  queued: "Chờ",
  preparing: "Đang nén…",
  uploading: "",
  processing: "Đang lưu lên Drive…",
  originals: "",
  done: "Hoàn tất",
  error: "Lỗi",
  cancelled: "Đã huỷ",
};

function buildFormData(entry: UploadEntry, item: UploadQueueItem, prepared: PreparedUpload): FormData {
  const formData = new FormData();
  const baseName = baseNameOf(item.file.name);
  // Preview luôn là JPEG (kể cả khi file gốc là RAW) — đặt đuôi .jpg cho BE.
  formData.append("file", prepared.blob, `${baseName}.jpg`);
  formData.append("thumbnail", prepared.thumbnailBlob, `${baseName}_thumb.jpg`);
  formData.append("client_upload_id", entry.id);
  formData.append("original_base_filename", baseName);
  formData.append("original_filename", item.file.name);
  formData.append("original_size_bytes", String(item.file.size));
  formData.append("original_checksum", prepared.checksum);
  formData.append("source_kind", prepared.sourceKind);
  formData.append("width", String(prepared.width));
  formData.append("height", String(prepared.height));
  if (prepared.capturedAt) {
    // Giờ gốc của máy; BE tự cộng độ lệch giờ của máy để ra captured_at đã đồng bộ.
    formData.append("captured_at", prepared.capturedAt);
    formData.append("exif_captured_at", prepared.capturedAt);
  }
  if (item.cameraOffsetSeconds) {
    formData.append("camera_time_offset_seconds", String(Math.round(item.cameraOffsetSeconds)));
  }
  const exifFields: [string, string | number | null][] = [
    ["camera_make", prepared.exif.cameraMake],
    ["camera_model", prepared.exif.cameraModel],
    ["camera_serial", prepared.exif.cameraSerial],
    ["lens_model", prepared.exif.lensModel],
    ["focal_length_mm", prepared.exif.focalLengthMm],
    ["f_number", prepared.exif.fNumber],
    ["exposure_time_s", prepared.exif.exposureTimeS],
    ["iso", prepared.exif.iso !== null ? Math.round(prepared.exif.iso) : null],
  ];
  for (const [key, value] of exifFields) {
    if (value !== null && value !== "" && !(typeof value === "number" && !Number.isFinite(value))) {
      formData.append(key, String(value));
    }
  }
  if (item.sharpnessScore !== undefined) formData.append("sharpness_score", String(item.sharpnessScore));
  if (item.eyeStatus) formData.append("eye_status", item.eyeStatus);
  if (item.cullingFlag) formData.append("culling_flag", item.cullingFlag);
  if (item.sceneId) formData.append("scene_id", item.sceneId);
  if (item.burstClusterId) formData.append("burst_cluster_id", item.burstClusterId);
  if (item.isBestInCluster) formData.append("is_best_in_cluster", "true");
  if (prepared.faceCropsProvided) {
    formData.append("face_crops_provided", "true");
    formData.append("face_crop_regions", JSON.stringify(prepared.faceCropRegions));
    prepared.faceCrops.forEach((crop, index) => formData.append("face_crops", crop, `face_${index}.jpg`));
  }
  return formData;
}

/** Đọc lại trạng thái sau await — PTG có thể đã huỷ ảnh trong lúc chờ. */
function isCancelled(entry: UploadEntry): boolean {
  return entry.status === "cancelled";
}

function PhotoUploadPanel(
  { albumId, preset, storagePolicy, onUploaded, initialItems }: PhotoUploadPanelProps,
  ref: React.Ref<PhotoUploadPanelHandle>
) {
  const inputRef = useRef<HTMLInputElement>(null);
  const zipInputRef = useRef<HTMLInputElement>(null);
  const consumedInitialItems = useRef(false);
  // Hàng đợi sống ngoài React state (các promise nén/upload cập nhật trực tiếp), state chỉ để
  // kích hoạt vẽ lại có giới hạn tần suất.
  const entriesRef = useRef<UploadEntry[]>([]);
  const [, setRenderTick] = useState(0);
  const renderTimerRef = useRef<number | null>(null);
  const pausedRef = useRef<PauseState>(null);
  const [notice, setNotice] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const [quotaWarning, setQuotaWarning] = useState<string | null>(null);
  const quotaCacheRef = useRef<{ at: number; free: number | null } | null>(null);
  const [restorable, setRestorable] = useState<PersistedUploadEntry[]>([]);
  // Giá trị mới nhất của props cho các callback chạy dài (upload kéo dài qua nhiều lần render).
  const latestRef = useRef({ albumId, preset, onUploaded, storagePolicy });
  useEffect(() => {
    latestRef.current = { albumId, preset, onUploaded, storagePolicy };
  });

  function scheduleRender() {
    if (renderTimerRef.current !== null) return;
    renderTimerRef.current = window.setTimeout(() => {
      renderTimerRef.current = null;
      setRenderTick((tick) => tick + 1);
    }, RENDER_THROTTLE_MS);
  }

  function setPaused(state: PauseState) {
    pausedRef.current = state;
    scheduleRender();
  }

  function persistEntry(entry: UploadEntry) {
    if (!entry.persisted) return;
    const { source } = entry;
    const record: PersistedUploadEntry = {
      id: entry.id,
      albumId: latestRef.current.albumId,
      createdAt: Date.now(),
      source: source.type === "drive" ? "drive" : "local",
      name: entry.name,
      size: entry.size,
      photoId: entry.photoId,
      meta: {},
    };
    if (source.type === "drive") record.driveFileId = source.driveFileId;
    if (source.type === "local") {
      const { item } = source;
      Object.assign(record, { handle: item.handle, rawHandle: item.rawHandle, rootHandle: item.rootHandle });
      record.meta = {
        cameraOffsetSeconds: item.cameraOffsetSeconds,
        sceneId: item.sceneId,
        burstClusterId: item.burstClusterId,
        isBestInCluster: item.isBestInCluster,
        faceBoxes: item.faceBoxes,
        sharpnessScore: item.sharpnessScore,
        eyeStatus: item.eyeStatus,
        cullingFlag: item.cullingFlag,
      };
    }
    putPersistedEntries([record]).catch(() => {});
  }

  function forget(entry: UploadEntry) {
    if (entry.persisted) deletePersistedEntry(entry.id).catch(() => {});
  }

  function finish(entry: UploadEntry) {
    entry.status = "done";
    entry.prepared = undefined;
    entry.abort = undefined;
    forget(entry);
  }

  /** Xử lý lỗi theo loại: thử lại (backoff), dừng cả hàng đợi, hoặc lỗi riêng ảnh này. */
  function handleFailure(entry: UploadEntry, err: unknown, fallbackMessage: string) {
    entry.abort = undefined;
    if (entry.status === "cancelled") return;
    const failure = classifyUploadError(err, navigator.onLine);
    if (failure.action === "pause") {
      entry.status = "queued";
      setPaused({ reason: failure.reason, message: failure.message });
      return;
    }
    if (failure.action === "retry") {
      entry.attempts += 1;
      if (entry.attempts < MAX_ATTEMPTS) {
        const delay = retryDelayMs(entry.attempts, failure.retryAfterMs);
        entry.status = "queued";
        entry.retryAt = Date.now() + delay;
        entry.error = `Lỗi tạm thời (${failure.code}) — thử lại lần ${entry.attempts + 1} sau ${Math.round(delay / 1000)}s`;
        window.setTimeout(pump, delay);
        return;
      }
    }
    entry.status = "error";
    entry.prepared = undefined;
    entry.error = failure.action === "fail" ? failure.message : getErrorMessage(err, fallbackMessage);
    // Lỗi dữ liệu thử lại cũng vô ích — không giữ để tiếp tục sau khi tải lại trang.
    if (failure.action === "fail") forget(entry);
  }

  async function startPrepare(entry: UploadEntry) {
    entry.status = "preparing";
    try {
      const { source } = entry;
      if (source.type === "zip") {
        // Giải nén đúng lúc tới lượt — không bung cả ZIP vào bộ nhớ.
        const file = await extractZipEntry(source.zip, source.primary);
        const rawFile =
          source.raw && policyStoresRaw(latestRef.current.storagePolicy)
            ? await extractZipEntry(source.zip, source.raw)
            : undefined;
        entry.source = { type: "local", item: { file, rawFile } };
      }
      if (entry.source.type !== "local") return;
      const { preset: currentPreset } = latestRef.current;
      const prepared = await prepareUpload(entry.source.item.file, {
        maxLongEdgePx: currentPreset.maxLongEdgePx,
        jpegQuality: currentPreset.jpegQuality,
        faceBoxes: entry.source.item.faceBoxes ?? null,
      });
      if (isCancelled(entry)) return;
      entry.checksum = prepared.checksum;
      // Cùng 1 file gốc đã nằm trong hàng đợi (chọn trùng thư mục/file) — không upload lại.
      const sameFile = entriesRef.current.some(
        (other) => other !== entry && other.checksum === prepared.checksum && !["error", "cancelled"].includes(other.status)
      );
      if (sameFile) {
        entry.outcome = "duplicate";
        finish(entry);
        return;
      }
      entry.prepared = prepared;
      entry.status = "queued";
    } catch (err) {
      if (isCancelled(entry)) return;
      entry.status = "error";
      entry.error = getErrorMessage(err, "Không đọc/nén được ảnh");
      forget(entry);
    } finally {
      scheduleRender();
      pump();
    }
  }

  function afterPhotoCreated(entry: UploadEntry, photo: Photo, duplicate: boolean) {
    entry.photoId = photo.id;
    entry.prepared = undefined;
    entry.attempts = 0;
    entry.error = undefined;
    if (duplicate) entry.outcome = "duplicate";
    const storedName = photo.stored_base_filename;
    if (!duplicate && storedName && storedName !== photo.original_base_filename) {
      entry.outcome = "renamed";
      entry.storedName = storedName;
    }
    if (!duplicate) latestRef.current.onUploaded(photo);
    // Ảnh import từ Drive: BE tự trỏ "JPG gốc" vào file nguồn, không còn gì để upload.
    const originals = entry.source.type === "local" ? originalsFor(entry.source.item, latestRef.current.storagePolicy) : [];
    entry.pendingOriginals = originals.map((o) => o.kind);
    if (originals.length === 0) {
      finish(entry);
      return;
    }
    entry.status = "queued";
    persistEntry(entry);
  }

  function startPreviewUpload(entry: UploadEntry) {
    const abort = new AbortController();
    entry.abort = abort;
    entry.status = "uploading";
    entry.progress = 0;
    entry.retryAt = undefined;
    const { source } = entry;
    const request =
      source.type === "drive"
        ? api.post<{ photo: Photo; duplicate?: boolean }>(
            `/api/albums/${latestRef.current.albumId}/photos/import-drive`,
            {
              drive_file_id: source.driveFileId,
              client_upload_id: entry.id,
              tz_offset_minutes: new Date().getTimezoneOffset(),
            },
            { signal: abort.signal }
          )
        : api.post<{ photo: Photo; duplicate?: boolean }>(
            `/api/albums/${latestRef.current.albumId}/photos`,
            buildFormData(entry, (source as { item: UploadQueueItem }).item, entry.prepared!),
            {
              signal: abort.signal,
              onUploadProgress: (event) => {
                if (!event.total) return;
                entry.progress = Math.round((event.loaded / event.total) * 100);
                if (event.loaded >= event.total) entry.status = "processing";
                scheduleRender();
              },
            }
          );
    if (source.type === "drive") entry.status = "processing";
    request
      .then(({ data }) => afterPhotoCreated(entry, data.photo, data.duplicate === true))
      .catch((err: unknown) => handleFailure(entry, err, "Upload thất bại"))
      .finally(() => {
        scheduleRender();
        pump();
      });
  }

  async function startOriginals(entry: UploadEntry) {
    if (entry.source.type !== "local" || !entry.photoId) return;
    const abort = new AbortController();
    entry.abort = abort;
    entry.status = "originals";
    entry.retryAt = undefined;
    const files = originalsFor(entry.source.item, latestRef.current.storagePolicy).filter((o) =>
      entry.pendingOriginals?.includes(o.kind)
    );
    const totalBytes = files.reduce((sum, o) => sum + o.file.size, 0) || 1;
    let doneBytes = 0;
    try {
      for (const original of files) {
        await uploadOriginal({
          albumId: latestRef.current.albumId,
          photoId: entry.photoId,
          kind: original.kind,
          file: original.file,
          signal: abort.signal,
          onProgress: (sent) => {
            entry.progress = Math.round(((doneBytes + sent) / totalBytes) * 100);
            scheduleRender();
          },
        });
        doneBytes += original.file.size;
        entry.pendingOriginals = entry.pendingOriginals?.filter((kind) => kind !== original.kind);
        entry.attempts = 0;
      }
      finish(entry);
    } catch (err) {
      handleFailure(entry, err, "Upload file gốc thất bại");
    } finally {
      scheduleRender();
      pump();
    }
  }

  /** Khởi động thêm việc nén/upload cho tới khi đủ giới hạn song song. */
  function pump() {
    if (pausedRef.current) {
      scheduleRender();
      return;
    }
    const entries = entriesRef.current;
    const now = Date.now();
    let busy = entries.filter((e) => BUSY_STATUSES.includes(e.status)).length;
    for (const entry of entries) {
      if (busy >= UPLOAD_CONCURRENCY) break;
      if (entry.status !== "queued" || (entry.retryAt ?? 0) > now) continue;
      if (entry.photoId) {
        void startOriginals(entry);
      } else if (entry.source.type === "drive" || entry.prepared) {
        startPreviewUpload(entry);
      } else {
        continue;
      }
      busy += 1;
    }

    // Không nén vượt quá số ảnh sắp được upload — ảnh đã nén nằm chờ trong RAM.
    let preparing = entries.filter((e) => e.status === "preparing").length;
    const preparedWaiting = entries.filter((e) => e.status === "queued" && e.prepared).length;
    for (const entry of entries) {
      if (preparing >= PREPARE_CONCURRENCY) break;
      if (preparing + preparedWaiting >= PREPARE_CONCURRENCY + UPLOAD_CONCURRENCY) break;
      if (entry.status === "queued" && !entry.prepared && !entry.photoId && entry.source.type !== "drive") {
        void startPrepare(entry);
        preparing += 1;
      }
    }
    scheduleRender();
  }

  /** Cảnh báo sớm khi lô ảnh sắp upload vượt dung lượng Drive còn trống (không chặn). */
  async function checkQuota(estimatedBytes: number) {
    try {
      let cached = quotaCacheRef.current;
      if (!cached || Date.now() - cached.at > QUOTA_CACHE_MS) {
        const { data } = await api.get<{ quota: { free_bytes: number | null } }>("/api/drive/quota");
        cached = { at: Date.now(), free: data.quota.free_bytes };
        quotaCacheRef.current = cached;
      }
      const pendingBytes = estimatedBytes;
      if (cached.free !== null && pendingBytes > cached.free) {
        setQuotaWarning(
          `Google Drive còn trống ${formatBytes(cached.free)}, lô ảnh này cần khoảng ${formatBytes(pendingBytes)}. ` +
            "Hàng đợi sẽ tự dừng khi Drive đầy — nên giải phóng dung lượng trước."
        );
      } else {
        setQuotaWarning(null);
      }
    } catch {
      // Không đọc được dung lượng thì thôi — lỗi thật (nếu có) sẽ hiện khi upload.
    }
  }

  function enqueueEntries(newEntries: UploadEntry[], estimatedBytes: number) {
    if (newEntries.length === 0) return;
    entriesRef.current = [...entriesRef.current, ...newEntries];
    const toPersist = newEntries.filter((entry) => entry.persisted);
    toPersist.forEach(persistEntry);
    void checkQuota(estimatedBytes);
    pump();
  }

  function newEntry(source: Source, name: string, size: number, persisted: boolean, id: string = crypto.randomUUID()): UploadEntry {
    return { id, source, name, size, status: "queued", progress: 0, attempts: 0, persisted };
  }

  function previewBytes(): number {
    const { preset: current } = latestRef.current;
    return estimatePreviewBytes(current.maxLongEdgePx, current.jpegQuality);
  }

  function enqueue(items: UploadQueueItem[]) {
    const policy = latestRef.current.storagePolicy;
    const entries = items.map((item) =>
      newEntry({ type: "local", item }, item.file.name, item.file.size, Boolean(item.handle))
    );
    const estimate = items.reduce(
      (sum, item) => sum + previewBytes() + originalsFor(item, policy).reduce((s, o) => s + o.file.size, 0),
      0
    );
    enqueueEntries(entries, estimate);
  }

  async function enqueueZip(zip: File) {
    setNotice({ tone: "info", text: `Đang đọc "${zip.name}"…` });
    try {
      const { items, skipped } = pairZipPhotos(await readZipEntries(zip));
      if (items.length === 0) {
        setNotice({ tone: "error", text: `"${zip.name}" không có ảnh JPG/RAW nào.` });
        return;
      }
      const policy = latestRef.current.storagePolicy;
      const entries = items.map((zipItem) =>
        newEntry(
          { type: "zip", zip, primary: zipItem.primary, raw: zipItem.raw },
          zipItem.primary.name.split("/").pop() ?? zipItem.primary.name,
          zipItem.primary.uncompressedSize,
          false
        )
      );
      const estimate = items.reduce((sum, zipItem) => {
        let bytes = previewBytes();
        if (policyStoresJpg(policy) && isJpegFileName(zipItem.primary.name)) bytes += zipItem.primary.uncompressedSize;
        const raw = zipItem.raw ?? (isRawFileName(zipItem.primary.name) ? zipItem.primary : null);
        if (policyStoresRaw(policy) && raw) bytes += raw.uncompressedSize;
        return sum + bytes;
      }, 0);
      enqueueEntries(entries, estimate);
      setNotice({
        tone: "info",
        text: `Đã thêm ${items.length} ảnh từ "${zip.name}" — giải nén từng ảnh ngay trên máy khi tới lượt.${
          skipped > 0 ? ` Bỏ qua ${skipped} file không phải ảnh.` : ""
        }`,
      });
    } catch (err) {
      setNotice({ tone: "error", text: getErrorMessage(err, "Không đọc được file ZIP") });
    }
  }

  async function importFromDrive() {
    setNotice(null);
    try {
      const picked = await pickDriveImages();
      if (picked.length === 0) return;
      const entries = picked.map((file) =>
        newEntry({ type: "drive", driveFileId: file.id }, file.name, file.sizeBytes ?? 0, true)
      );
      enqueueEntries(entries, picked.length * previewBytes());
      setNotice({ tone: "info", text: `Đang import ${picked.length} ảnh từ Google Drive.` });
    } catch (err) {
      setNotice({ tone: "error", text: getErrorMessage(err, "Không mở được Google Drive") });
    }
  }

  function retryEntry(entry: UploadEntry) {
    entry.status = "queued";
    entry.attempts = 0;
    entry.error = undefined;
    entry.retryAt = undefined;
  }

  function retryFailed() {
    entriesRef.current.filter((e) => e.status === "error" && e.canRetry !== false).forEach(retryEntry);
    pump();
  }

  function cancelEntry(entry: UploadEntry) {
    entry.status = "cancelled";
    entry.abort?.abort();
    entry.abort = undefined;
    entry.prepared = undefined;
    forget(entry);
    scheduleRender();
    pump();
  }

  function cancelAllWaiting() {
    entriesRef.current.filter((e) => e.status === "queued" || e.status === "error").forEach(cancelEntry);
  }

  function togglePause() {
    if (pausedRef.current) {
      setPaused(null);
      // Thử lại ngay các ảnh đang chờ hẹn giờ.
      entriesRef.current.forEach((e) => {
        if (e.status === "queued") e.retryAt = undefined;
      });
      pump();
    } else {
      setPaused({ reason: "manual", message: "Đã tạm dừng — ảnh đang upload dở sẽ chạy nốt." });
    }
  }

  function clearFinished() {
    entriesRef.current = entriesRef.current.filter((e) => ACTIVE_STATUSES.includes(e.status));
    setNotice(null);
    scheduleRender();
  }

  /** Tiếp tục các ảnh còn dở từ lần trước (sau khi tải lại trang / đóng trình duyệt). */
  async function resumePersisted() {
    const rows = restorable;
    setRestorable([]);
    const entries: UploadEntry[] = [];
    const roots = new Set<FileSystemDirectoryHandle>();
    for (const row of rows) if (row.rootHandle) roots.add(row.rootHandle);
    // Xin quyền đọc trên thư mục gốc 1 lần — các file con dùng chung quyền đó.
    for (const root of roots) {
      await root.requestPermission({ mode: "read" }).catch(() => "denied");
    }
    for (const row of rows) {
      if (entriesRef.current.some((e) => e.id === row.id)) continue;
      if (row.source === "drive" && row.driveFileId) {
        const entry = newEntry({ type: "drive", driveFileId: row.driveFileId }, row.name, row.size, true, row.id);
        entry.photoId = row.photoId;
        if (entry.photoId) {
          deletePersistedEntry(row.id).catch(() => {});
          continue;
        }
        entries.push(entry);
        continue;
      }
      try {
        if (!row.handle) throw new Error("thiếu handle");
        if (!row.rootHandle) await row.handle.requestPermission({ mode: "read" });
        const file = await row.handle.getFile();
        const rawFile = row.rawHandle ? await row.rawHandle.getFile().catch(() => undefined) : undefined;
        const item: UploadQueueItem = { ...row.meta, file, rawFile, handle: row.handle, rawHandle: row.rawHandle, rootHandle: row.rootHandle };
        const entry = newEntry({ type: "local", item }, file.name, file.size, true, row.id);
        if (row.photoId) {
          entry.photoId = row.photoId;
          entry.pendingOriginals = originalsFor(item, latestRef.current.storagePolicy).map((o) => o.kind);
        }
        entries.push(entry);
      } catch {
        const entry = newEntry({ type: "drive", driveFileId: "" }, row.name, row.size, false, row.id);
        entry.status = "error";
        entry.canRetry = false;
        entry.error = "Không mở lại được file trên máy (đã bị di chuyển/xoá, hoặc chưa cấp quyền đọc).";
        entries.push(entry);
        deletePersistedEntry(row.id).catch(() => {});
      }
    }
    enqueueEntries(entries, 0);
  }

  function discardPersisted() {
    setRestorable([]);
    clearPersistedEntries(latestRef.current.albumId).catch(() => {});
  }

  useEffect(() => {
    if (consumedInitialItems.current) return;
    if (!initialItems || initialItems.length === 0) return;
    consumedInitialItems.current = true;
    enqueue(initialItems);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialItems]);

  // Ảnh còn dở từ lần trước (IndexedDB) — hỏi PTG có tiếp tục không.
  useEffect(() => {
    let cancelled = false;
    listPersistedEntries(albumId)
      .then((rows) => {
        if (cancelled) return;
        const inQueue = new Set(entriesRef.current.map((e) => e.id));
        setRestorable(rows.filter((row) => !inQueue.has(row.id)));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [albumId]);

  // Mất mạng -> tạm dừng cả hàng đợi; có mạng lại -> tự chạy tiếp.
  useEffect(() => {
    function handleOffline() {
      if (!pausedRef.current) setPaused({ reason: "offline", message: PAUSE_MESSAGE.offline });
    }
    function handleOnline() {
      if (pausedRef.current?.reason === "offline") {
        setPaused(null);
        entriesRef.current.forEach((e) => {
          if (e.status === "queued") e.retryAt = undefined;
        });
        pump();
      }
    }
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Đóng/tải lại tab giữa chừng thì các ảnh chưa upload bị bỏ dở — hỏi lại trước.
  useEffect(() => {
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      if (!entriesRef.current.some((e) => ACTIVE_STATUSES.includes(e.status))) return;
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, []);

  useEffect(
    () => () => {
      if (renderTimerRef.current !== null) window.clearTimeout(renderTimerRef.current);
    },
    []
  );

  function enqueueFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    const zips = files.filter((file) => file.name.toLowerCase().endsWith(".zip"));
    zips.forEach((zip) => void enqueueZip(zip));
    enqueue(pairSelectedFiles(files));
  }

  useImperativeHandle(ref, () => ({
    openFileDialog: () => inputRef.current?.click(),
    enqueueFiles,
    openZipDialog: () => zipInputRef.current?.click(),
    importFromDrive: () => void importFromDrive(),
  }));

  function handleFilesSelected(fileList: FileList | null) {
    if (!fileList) return;
    enqueueFiles(fileList);
    if (inputRef.current) inputRef.current.value = "";
  }

  function handleZipSelected(fileList: FileList | null) {
    const zip = fileList?.[0];
    if (zip) void enqueueZip(zip);
    if (zipInputRef.current) zipInputRef.current.value = "";
  }

  const entries = entriesRef.current.filter((e) => e.status !== "cancelled");
  const total = entries.length;
  const doneCount = entries.filter((e) => e.status === "done").length;
  const failed = entries.filter((e) => e.status === "error");
  const inFlight = entries.filter((e) => ["preparing", ...BUSY_STATUSES].includes(e.status));
  const waiting = entries.filter((e) => e.status === "queued");
  const duplicateCount = entries.filter((e) => e.outcome === "duplicate").length;
  const renamed = entries.filter((e) => e.outcome === "renamed");
  const isActive = inFlight.length > 0 || waiting.length > 0;
  const paused = pausedRef.current;
  // Ảnh đang upload tính theo %; đang nén/chờ tính 0.
  const overallPercent = total === 0
    ? 0
    : Math.round(
        ((doneCount +
          entries
            .filter((e) => e.status === "uploading" || e.status === "originals")
            .reduce((sum, e) => sum + e.progress / 100, 0)) /
          total) *
          100
      );
  const listed = [...inFlight, ...failed, ...waiting.filter((e) => e.error)].slice(0, LIST_LIMIT);

  function statusText(entry: UploadEntry): string {
    if (entry.status === "uploading") return `${entry.progress}%`;
    if (entry.status === "originals") {
      return `File gốc ${entry.pendingOriginals?.map((k) => k.toUpperCase()).join(" + ") ?? ""} ${entry.progress}%`;
    }
    if (entry.status === "processing" && entry.source.type === "drive") return "Đang import từ Drive…";
    if (entry.status === "preparing" && entry.source.type === "zip") return "Đang giải nén…";
    return STATUS_LABEL[entry.status];
  }

  const hasContent = total > 0 || notice || quotaWarning || restorable.length > 0;

  return (
    <div>
      <input
        ref={inputRef}
        type="file"
        multiple
        accept={`${ACCEPT_ATTRIBUTE},.zip`}
        onChange={(e) => handleFilesSelected(e.target.files)}
        className="sr-only"
      />
      <input
        ref={zipInputRef}
        type="file"
        accept=".zip,application/zip"
        onChange={(e) => handleZipSelected(e.target.files)}
        className="sr-only"
      />

      {hasContent && (
        <div className="mt-4 space-y-2 rounded-lg border border-white/10 bg-zinc-900 p-3">
          {restorable.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-indigo-500/30 bg-indigo-950/40 px-3 py-2 text-xs text-indigo-100">
              <span>Còn {restorable.length} ảnh chưa tải xong từ lần trước.</span>
              <span className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void resumePersisted()}
                  className="rounded-lg bg-indigo-500 px-2.5 py-1 font-medium text-white hover:bg-indigo-400"
                >
                  Tiếp tục tải
                </button>
                <button type="button" onClick={discardPersisted} className="text-indigo-300 hover:text-white">
                  Bỏ qua
                </button>
              </span>
            </div>
          )}

          {paused && (
            <div
              className={`rounded-md px-3 py-2 text-xs ${
                paused.reason === "manual" || paused.reason === "offline"
                  ? "border border-white/10 bg-zinc-950 text-zinc-300"
                  : "border border-rose-500/30 bg-rose-950/50 text-rose-200"
              }`}
            >
              {paused.message}
            </div>
          )}
          {quotaWarning && (
            <div className="rounded-md border border-amber-500/30 bg-amber-950/50 px-3 py-2 text-xs text-amber-200">
              {quotaWarning}
            </div>
          )}
          {notice && (
            <div
              className={`rounded-md px-3 py-2 text-xs ${
                notice.tone === "error" ? "bg-red-950/50 text-red-300" : "bg-zinc-950 text-zinc-300"
              }`}
            >
              {notice.text}
            </div>
          )}

          {total > 0 && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="text-zinc-100">
                  {paused ? "Đã tạm dừng" : isActive ? "Đang tải ảnh lên Drive" : "Đã tải xong"} · {doneCount}/{total} ảnh
                  {failed.length > 0 && <span className="text-red-400"> · {failed.length} lỗi</span>}
                </span>
                <div className="flex items-center gap-2">
                  {(isActive || paused) && (
                    <button
                      type="button"
                      onClick={togglePause}
                      className="rounded-lg border border-white/10 px-2 py-1 text-xs text-zinc-100 hover:bg-zinc-800"
                    >
                      {paused ? "Tiếp tục" : "Tạm dừng"}
                    </button>
                  )}
                  {failed.length > 0 && (
                    <button
                      type="button"
                      onClick={retryFailed}
                      className="rounded-lg border border-white/10 px-2 py-1 text-xs text-zinc-100 hover:bg-zinc-800"
                    >
                      Thử lại {failed.length} ảnh lỗi
                    </button>
                  )}
                  {(waiting.length > 0 || failed.length > 0) && (
                    <button
                      type="button"
                      onClick={cancelAllWaiting}
                      className="rounded-lg border border-white/10 px-2 py-1 text-xs text-zinc-400 hover:bg-zinc-800"
                    >
                      Huỷ ảnh chưa tải
                    </button>
                  )}
                  {!isActive && (
                    <button
                      type="button"
                      onClick={clearFinished}
                      className="rounded-lg border border-white/10 px-2 py-1 text-xs text-zinc-400 hover:bg-zinc-800"
                    >
                      Ẩn
                    </button>
                  )}
                </div>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                <div className="h-full rounded-full bg-indigo-500 transition" style={{ width: `${overallPercent}%` }} />
              </div>

              {listed.length > 0 && (
                <ul className="space-y-2">
                  {listed.map((entry) => (
                    <li key={entry.id} className="rounded-lg border border-white/10 bg-zinc-950 p-2">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="truncate text-zinc-100">
                          {entry.source.type === "drive" && <span className="mr-1 text-sky-400">Drive ·</span>}
                          {entry.name}
                        </span>
                        <span className="flex shrink-0 items-center gap-2 text-zinc-400">
                          {statusText(entry)}
                          {entry.status === "error" && entry.canRetry !== false && (
                            <button
                              type="button"
                              onClick={() => {
                                retryEntry(entry);
                                pump();
                              }}
                              className="rounded-lg border border-white/10 px-1.5 py-0.5 text-[11px] text-zinc-100 hover:bg-zinc-800"
                            >
                              Thử lại
                            </button>
                          )}
                          {entry.status !== "done" && (
                            <button
                              type="button"
                              onClick={() => cancelEntry(entry)}
                              title="Huỷ ảnh này"
                              className="rounded px-1 text-zinc-500 hover:bg-white/10 hover:text-white"
                            >
                              ✕
                            </button>
                          )}
                        </span>
                      </div>
                      {(entry.status === "uploading" || entry.status === "originals") && (
                        <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-zinc-800">
                          <div className="h-full rounded-full bg-indigo-500" style={{ width: `${entry.progress}%` }} />
                        </div>
                      )}
                      {entry.error && (
                        <p className={`mt-1 text-[11px] ${entry.status === "error" ? "text-red-400" : "text-amber-300"}`}>
                          {entry.error}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {waiting.length > 0 && <p className="text-[11px] text-zinc-500">{waiting.length} ảnh đang chờ tới lượt</p>}
              {duplicateCount > 0 && (
                <p className="text-[11px] text-zinc-400">
                  Bỏ qua {duplicateCount} ảnh đã có trong album (trùng nội dung file gốc hoặc đã import).
                </p>
              )}
              {renamed.length > 0 && (
                <div className="text-[11px] text-amber-300">
                  <p>
                    {renamed.length} ảnh trùng tên với ảnh khác trong album (thường do 2 máy ảnh cùng đánh
                    số) — đã lưu với tên mới:
                  </p>
                  <ul className="mt-1 space-y-0.5 text-amber-200/80">
                    {renamed.slice(0, 5).map((entry) => (
                      <li key={entry.id} className="truncate">
                        {entry.name} → {entry.storedName}.jpg
                      </li>
                    ))}
                    {renamed.length > 5 && <li>… và {renamed.length - 5} ảnh khác</li>}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default forwardRef(PhotoUploadPanel);
