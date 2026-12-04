// Bước 1.6 — gắn kết quả culling vào UI CHÍNH: bước tiền-upload trong luồng Admin.
// PTG chọn thư mục ảnh gốc trên máy, hệ thống phân tích (độ nét/mắt/trùng lặp — Bước
// 1.3-1.5, chạy trong Web Worker để không chặn UI), hiển thị lưới ảnh có nhãn xanh/vàng/đỏ,
// PTG duyệt nhanh bằng phím tắt để chọn giữ/loại, rồi đưa danh sách "giữ" sang upload thật.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent as ReactSyntheticEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useWindowVirtualizer } from "@tanstack/react-virtual";
import { api } from "../../lib/api";
import { useFocusTrap } from "../../lib/useFocusTrap";
import {
  FILE_SYSTEM_ACCESS_UNSUPPORTED_MESSAGE,
  isFileSystemAccessSupported,
  pickLocalPhotoFolder,
  QUARANTINE_FOLDER_NAME,
  scanLocalPhotoFolder,
  type LocalFolderScanResult,
} from "../../lib/localFolderImport";
import { buildImportItems, summarizeImport, type ImportItem } from "../../lib/photoPairing";
import { formatLabel, isRawFileName } from "../../lib/photoFormats";
import {
  cameraKeyOf,
  summarizeCameras,
  syncedTimestampMs,
  type CameraOffsets,
} from "../../lib/cameraSync";
import CameraSyncPanel from "../../components/CameraSyncPanel";
import type {
  CullingTestItem,
  CullingTestProgress,
} from "../../lib/culling/cullingPipeline";
import { saveCullGrouping } from "../../lib/culling/cullHandoff";
import { runCullingTestInWorker } from "../../lib/culling/cullingWorkerClient";
import { classifyCullingFlag, type CullingFlag } from "../../lib/culling/cullingFlag";
import { groupScenesAndBursts } from "../../lib/culling/sceneGrouping";
import {
  scoreBursts,
  scorePhoto,
  type PhotoAnalysisResult,
  type RejectReason,
} from "../../lib/culling/burstScoring";
import {
  CULLING_PRESETS,
  DEFAULT_PRESET_ID,
  getCullingPreset,
  type CullingPresetId,
} from "../../lib/culling/cullingPresets";
import {
  describeStep,
  EMPTY_HISTORY,
  effectiveEdits,
  recordStep,
  redoStep,
  undoStep,
  type ColorLabel,
  type CullEdit,
  type CullHistory,
} from "../../lib/culling/cullHistory";
import {
  countTouchedPhotos,
  deleteCullSession,
  listCullSessions,
  loadCullSession,
  loadCullAnalysis,
  saveCullAnalysis,
  saveCullSession,
  savedStateFor,
  sessionKey,
  type SavedCullSession,
  type SavedPhotoState,
} from "../../lib/culling/cullSession";
import {
  buildCullCsv,
  buildFileListTxt,
  hasXmpContent,
  writeXmpSidecars,
  xmpRatingFor,
  type CullExportRow,
} from "../../lib/culling/cullExport";
import { downloadCsv, downloadTextFile } from "../../lib/culling/csvExport";
import { cropFacesFromFile } from "../../lib/culling/faceCrop";
import {
  copyKeptPairsToNewFolder,
  countPairFiles,
  emptyQuarantine,
  ensureReadWritePermission,
  listQuarantine,
  moveRejectedToQuarantine,
  restoreFromQuarantine,
  type LocalPhotoActionPair,
} from "../../lib/localFileActions";
import CompareSurveyView, {
  ColorLabelPicker,
  RatingStars,
  type CompareEntry,
  type CompareMode,
} from "../../components/cull/CompareSurveyView";
import { LABEL_KEYS, LABEL_NAME, LABEL_SWATCH, SURVEY_MAX } from "../../components/cull/cullLabels";
import type { UploadQueueItem } from "../../components/PhotoUploadPanel";
import type { Album } from "../../lib/types";
import type { EyeStatus } from "../../lib/culling/types";

// Bước rate màu — quyết định của PTG giờ CHÍNH LÀ 1 trong 3 màu (trùng với CullingFlag của
// AI), không còn tách riêng "chưa quyết" nữa: mỗi ảnh luôn có 1 màu ngay từ lúc phân tích
// xong (khởi tạo = gợi ý AI), PTG ghi đè bằng phím tắt G/Y/R hoặc bấm nút. Xanh = giữ (sẽ
// upload), Đỏ = loại, Vàng = cần xem lại (giữ nguyên trên lưới, không tự upload/xoá).
type Decision = CullingFlag;

// Bước 1.9 — trạng thái của hành động trên file cục bộ đang chạy (nếu có). Sprint 1: không còn
// xoá ảnh loại — chuyển vào thư mục _LensProof_Loai ("quarantine"), khôi phục được ("restore");
// chỉ "empty" (xoá hẳn thư mục ảnh loại, PTG xác nhận) là không hoàn tác.
type LocalActionKind = "copy" | "quarantine" | "restore" | "empty" | "xmp";

const LOCAL_ACTION_RUNNING_LABEL: Record<LocalActionKind, string> = {
  copy: "Đang sao chép",
  quarantine: "Đang chuyển ảnh loại",
  restore: "Đang khôi phục",
  empty: "Đang xoá thư mục ảnh loại",
  xmp: "Đang ghi XMP",
};

// Sprint 2 — phạm vi ảnh khi xuất danh sách TXT.
type ExportScope = "keep" | "keep_review" | "rated" | "labeled" | "all";
const EXPORT_SCOPE_LABEL: Record<ExportScope, string> = {
  keep: "Ảnh Giữ",
  keep_review: "Giữ + Xem lại",
  rated: "Có từ 1★",
  labeled: "Có nhãn màu",
  all: "Tất cả",
};

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)
  );
}
type LocalActionState =
  | { kind: "idle" }
  | { kind: "running"; action: LocalActionKind; done: number; total: number }
  | { kind: "done"; action: LocalActionKind; message: string }
  | { kind: "error"; action: LocalActionKind; message: string };

const REJECT_REASON_LABEL: Record<RejectReason, string> = {
  blink: "Nhắm mắt",
  out_of_focus: "Out nét",
};

const EYE_LABEL: Record<EyeStatus, string> = {
  open: "Mở",
  squint: "Nheo",
  closed: "Nhắm",
  no_face: "Không có mặt",
};
type ViewMode = "flat" | "scenes";

interface BurstGroup {
  burstId: number;
  items: CullingTestItem[];
  representative: CullingTestItem;
}

interface SceneGroup {
  sceneId: number;
  items: CullingTestItem[];
  bursts: BurstGroup[];
  startMs: number;
  endMs: number;
}

// Bước hiệu năng — đơn vị "hàng" để virtualize lưới ảnh: gom thẻ ảnh/header buổi chụp/khối
// burst mở rộng thành 1 danh sách phẳng theo view mode hiện tại (xem gridRows bên dưới),
// chỉ những hàng này mới được mount vào DOM khi nằm trong (hoặc gần) viewport.
type GridCard =
  | { kind: "item"; key: string; item: CullingTestItem }
  | { kind: "burstCollapsed"; key: string; burst: BurstGroup };

type GridRow =
  | { key: string; kind: "sceneHeader"; scene: SceneGroup }
  | { key: string; kind: "cards"; cards: GridCard[] }
  | { key: string; kind: "burstExpanded"; burst: BurstGroup };

const GRID_GAP_PX = 16;

function useGridColumnCount(containerWidth: number): number {
  if (containerWidth === 0) return 2;
  if (containerWidth < 640) return 2;
  if (containerWidth < 768) return 3;
  if (containerWidth < 1024) return 4;
  return 6;
}

function formatTimeRange(startMs: number, endMs: number): string {
  const fmt = (ms: number) =>
    new Date(ms).toLocaleTimeString("vi-VN", {
      hour: "2-digit",
      minute: "2-digit",
    });
  return startMs === endMs ? fmt(startMs) : `${fmt(startMs)}–${fmt(endMs)}`;
}

const FLAG_LABEL: Record<CullingFlag, string> = {
  green: "Nét, mắt mở",
  yellow: "Cần xem lại",
  red: "Mờ hoặc nhắm mắt",
};

const FLAG_DOT: Record<CullingFlag, string> = {
  green: "bg-emerald-500",
  yellow: "bg-amber-500",
  red: "bg-red-500",
};

const FLAG_OVERLAY: Record<CullingFlag, { bg: string; border: string; text: string; label: string }> = {
  green: { bg: "bg-emerald-950/60", border: "border-emerald-500/30", text: "text-emerald-300", label: "CHẤT LƯỢNG TỐT" },
  yellow: { bg: "bg-amber-950/60", border: "border-amber-500/30", text: "text-amber-300", label: "CẦN XEM LẠI" },
  red: { bg: "bg-rose-950/60", border: "border-rose-500/30", text: "text-rose-300", label: "MỜ HOẶC NHẮM MẮT" },
};

const EYE_RING: Record<EyeStatus, string> = {
  open: "ring-emerald-500",
  squint: "ring-amber-500",
  closed: "ring-red-500",
  no_face: "ring-neutral-600",
};

const DECISION_BADGE: Record<Decision, string> = {
  green: "bg-emerald-600 text-white",
  yellow: "bg-amber-500 text-white",
  red: "bg-red-600 text-white",
};

const DECISION_LABEL: Record<Decision, string> = {
  green: "Giữ",
  yellow: "Xem lại",
  red: "Loại",
};

const DECISION_DOT: Record<Decision, string> = {
  green: "bg-emerald-500",
  yellow: "bg-amber-500",
  red: "bg-red-500",
};

export default function AlbumCullPage() {
  const { albumId } = useParams<{ albumId: string }>();
  const navigate = useNavigate();
  const supported = isFileSystemAccessSupported();

  const [album, setAlbum] = useState<Album | null>(null);

  const [scanResult, setScanResult] = useState<LocalFolderScanResult | null>(
    null
  );
  const [scanError, setScanError] = useState<string | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  // Đồng bộ giờ nhiều máy ảnh: độ lệch (giây) theo camera key — áp vào gom buổi chụp/burst
  // và gửi kèm khi upload (BE lưu cả giờ gốc lẫn độ lệch).
  const [cameraOffsets, setCameraOffsets] = useState<CameraOffsets>({});
  // Ảnh đã chuyển vào thư mục ảnh loại trong phiên này — file không còn ở chỗ cũ, không được
  // upload/sao chép nữa (khôi phục rồi thì quét lại thư mục để dùng lại).
  const [movedPaths, setMovedPaths] = useState<Set<string>>(new Set());
  const [quarantineCount, setQuarantineCount] = useState(0);

  const [isRunning, setIsRunning] = useState(false);
  const [progress, setProgress] = useState<CullingTestProgress | null>(null);
  const [preparingUpload, setPreparingUpload] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const handoffInFlightRef = useRef(false);
  const mountedRef = useRef(false);
  const [runError, setRunError] = useState<string | null>(null);
  const abortRef = useRef<(() => void) | null>(null);

  const [items, setItems] = useState<CullingTestItem[]>([]);
  // Vị trí của mỗi ảnh trong danh sách đầu vào — pool worker trả kết quả theo thứ tự xử lý
  // xong (không cố định), dùng map này để chèn ảnh vào `items` đúng thứ tự file gốc.
  const inputIndexRef = useRef(new Map<string, number>());
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  // Màu gợi ý AI đã gán cho từng ảnh — để biết ảnh nào PTG chưa tự đổi màu, khi chấm lại theo
  // chùm burst (sau khi phân tích xong) thì chỉ cập nhật những ảnh đó.
  const aiFlagRef = useRef(new Map<string, CullingFlag>());
  // Bước hiệu năng — 2 bản blob nhẹ hơn nhiều so với file gốc (thường 20-40MB): `thumbnails`
  // (~900px, cho ô lưới) và `previews` (~2000px, cho màn hình xem full-screen). File gốc chỉ
  // cần đụng tới khi thật sự upload (Bước 2.3).
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const [previews, setPreviews] = useState<Record<string, string>>({});
  // Object URL của thumbnail/preview đã tạo — revoke hết khi rời trang. Mảng được push thêm,
  // KHÔNG gán lại ref.current, nên cleanup đọc đúng danh sách cuối cùng.
  const thumbnailUrlsRef = useRef<string[]>([]);

  const [reviewPath, setReviewPath] = useState<string | null>(null);
  const [autoSkipFlagged, setAutoSkipFlagged] = useState(true);

  const [viewMode, setViewMode] = useState<ViewMode>("scenes");
  // Lọc lưới/lượt duyệt theo quyết định Giữ/Xem lại/Loại. Thành viên của bộ lọc tính theo
  // ẢNH CHỤP NHANH quyết định lúc chọn bộ lọc (filterSnapshot), không theo quyết định hiện
  // tại: đổi màu 1 ảnh khi đang lọc không làm nó biến mất ngay khỏi lưới/lượt duyệt (index
  // ảnh đang xem không bị xô lệch). Ảnh mới phân tích xong sau lúc chụp nhanh thì dùng quyết
  // định hiện tại.
  const [decisionFilter, setDecisionFilter] = useState<Decision | "all">("all");
  const [filterSnapshot, setFilterSnapshot] = useState<Record<string, Decision>>({});
  const [expandedBursts, setExpandedBursts] = useState<Set<number>>(
    new Set()
  );

  // Sprint 2 — preset theo thể loại nhiếp ảnh: chỉnh ngưỡng/trọng số chấm điểm và cách chọn
  // chủ thể ưu tiên (cullingPresets.ts). Đổi preset -> ảnh PTG chưa tự đổi màu được chấm lại.
  const [presetId, setPresetId] = useState<CullingPresetId>(DEFAULT_PRESET_ID);
  const preset = getCullingPreset(presetId);
  const scoringConfig = preset.config;
  // handleItem chạy trong callback của worker (closure tạo lúc bấm "Bắt đầu phân tích") — đọc
  // preset/phiên khôi phục qua ref để luôn lấy giá trị mới nhất.
  const scoringConfigRef = useRef(scoringConfig);
  useEffect(() => {
    scoringConfigRef.current = scoringConfig;
  }, [scoringConfig]);

  // Sprint 2 — rating sao (0-5) và nhãn màu, độc lập với quyết định Giữ/Xem lại/Loại.
  const [ratings, setRatings] = useState<Record<string, number>>({});
  const [labels, setLabels] = useState<Record<string, ColorLabel>>({});

  // Sprint 2 — Undo/Redo các thao tác của PTG (cullHistory.ts).
  const [history, setHistory] = useState<CullHistory>(EMPTY_HISTORY);

  // Sprint 2 — chọn nhiều ảnh trên lưới (⌘/Ctrl + nhấp) để mở So sánh/Survey.
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  const [compareView, setCompareView] = useState<{
    mode: CompareMode;
    poolPaths: string[];
    initialPaths: string[];
  } | null>(null);

  // Sprint 2 — lưu/khôi phục phiên culling (cullSession.ts).
  const [savedSessions, setSavedSessions] = useState<SavedCullSession[]>([]);
  // Phiên đã lưu khớp thư mục vừa chọn + PTG có muốn khôi phục không.
  const [matchedSession, setMatchedSession] = useState<SavedCullSession | null>(null);
  const [restoreMatched, setRestoreMatched] = useState(true);
  // Phiên đang áp vào lượt phân tích hiện tại (null = bắt đầu mới).
  const activeRestoreRef = useRef<SavedCullSession | null>(null);
  // Quyết định PTG đã xác nhận được giữ khi AI chấm lại theo chùm.
  const manualDecisionPathsRef = useRef(new Set<string>());
  const [sessionSavedAt, setSessionSavedAt] = useState<number | null>(null);
  const lastViewedPathRef = useRef<string | null>(null);
  const [sessionSaveError, setSessionSaveError] = useState(false);
  const [analysisSaveError, setAnalysisSaveError] = useState(false);
  const pendingSessionSaveRef = useRef<(() => void) | null>(null);
  const sessionSaveTimerRef = useRef<number | null>(null);
  const sessionWriteRef = useRef<Promise<void>>(Promise.resolve());
  // Ảnh đang xem dở của phiên vừa khôi phục — gợi ý mở lại sau khi phân tích xong.
  const [resumePath, setResumePath] = useState<string | null>(null);

  // Sprint 2 — xuất TXT.
  const [exportScope, setExportScope] = useState<ExportScope>("keep");
  const [exportStripExtension, setExportStripExtension] = useState(true);
  const [xmpMarkRejected, setXmpMarkRejected] = useState(true);

  useEffect(() => {
    if (!albumId) return;
    listCullSessions(albumId)
      .then(setSavedSessions)
      .catch(() => setSessionSaveError(true));
  }, [albumId]);

  useEffect(() => {
    if (!albumId) return;
    api
      .get<{ album: Album }>(`/api/albums/${albumId}`)
      .then(({ data }) => setAlbum(data.album))
      .catch(() => {
        // Không chặn trang duyệt nếu riêng tên album lỗi tải.
      });
  }, [albumId]);

  useEffect(() => {
    const createdUrls = thumbnailUrlsRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.();
      createdUrls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  function resetForNewFolder() {
    flushSessionSave();
    sessionStartedRef.current = false;
    setScanError(null);
    setScanResult(null);
    setQuarantineCount(0);
    setItems([]);
    thumbnailUrlsRef.current.splice(0).forEach((url) => URL.revokeObjectURL(url));
    setThumbnails({});
    setPreviews({});
    setDecisions({});
    setRatings({});
    setLabels({});
    setHistory(EMPTY_HISTORY);
    setSelectedPaths(new Set());
    setCameraOffsets({});
    setMovedPaths(new Set());
    setLocalAction({ kind: "idle" });
    setMatchedSession(null);
    setSessionSavedAt(null);
    lastViewedPathRef.current = null;
    setReviewPath(null);
    setAnalysisSaveError(false);
    activeRestoreRef.current = null;
  }

  async function applyScanResult(result: LocalFolderScanResult, preferredSession?: SavedCullSession) {
    if (!albumId) return;
    const session =
      preferredSession ?? (await loadCullSession(sessionKey(albumId, result.folderName)).catch(() => {
        setSessionSaveError(true);
        return undefined;
      }));
    if (session) {
      setMatchedSession(session);
      setRestoreMatched(true);
    }
    setScanResult(result);
  }

  async function handlePickFolder() {
    resetForNewFolder();
    setIsScanning(true);
    try {
      const result = await pickLocalPhotoFolder();
      if (result) await applyScanResult(result);
    } catch (err) {
      setScanError(
        err instanceof Error ? err.message : "Không đọc được thư mục"
      );
    } finally {
      setIsScanning(false);
    }
  }

  // Sprint 2 — mở lại đúng thư mục của phiên đã lưu bằng handle lưu trong IndexedDB (trình
  // duyệt chỉ hỏi lại quyền đọc, không phải chọn lại thư mục).
  async function handleReopenSession(session: SavedCullSession) {
    resetForNewFolder();
    if (!session.rootHandle) {
      setScanError(`Phiên này không lưu được thư mục — bấm "Chọn thư mục" và chọn lại "${session.folderName}".`);
      return;
    }
    setIsScanning(true);
    try {
      const permission = await session.rootHandle.requestPermission({ mode: "read" });
      if (permission !== "granted") {
        setScanError("Trình duyệt không cấp quyền đọc thư mục của phiên đã lưu.");
        return;
      }
      await applyScanResult(await scanLocalPhotoFolder(session.rootHandle), session);
    } catch (err) {
      setScanError(
        err instanceof Error
          ? `Không mở lại được thư mục "${session.folderName}" (có thể đã bị đổi tên/xoá): ${err.message}`
          : "Không mở lại được thư mục của phiên đã lưu"
      );
    } finally {
      setIsScanning(false);
    }
  }

  async function handleDeleteSession(session: SavedCullSession) {
    if (!window.confirm(`Xoá phiên culling đã lưu của thư mục "${session.folderName}"? File ảnh không bị ảnh hưởng.`)) {
      return;
    }
    try {
      await sessionWriteRef.current;
      await deleteCullSession(session.key);
    } catch {
      setScanError("Không xoá được phiên culling đã lưu.");
      return;
    }
    setSavedSessions((prev) => prev.filter((s) => s.key !== session.key));
    if (matchedSession?.key === session.key) setMatchedSession(null);
  }

  function handleItem(item: CullingTestItem, inputIndex: number) {
    const path = item.file.relativePath;
    inputIndexRef.current.set(path, inputIndex);
    const thumbnailUrl = URL.createObjectURL(item.thumbnailBlob);
    const previewUrl = URL.createObjectURL(item.previewBlob);
    thumbnailUrlsRef.current.push(thumbnailUrl, previewUrl);
    setThumbnails((prev) => ({ ...prev, [path]: thumbnailUrl }));
    setPreviews((prev) => ({ ...prev, [path]: previewUrl }));
    setItems((prev) => {
      const indexOf = (it: CullingTestItem) =>
        inputIndexRef.current.get(it.file.relativePath) ?? 0;
      let lo = 0;
      let hi = prev.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (indexOf(prev[mid]) < inputIndex) lo = mid + 1;
        else hi = mid;
      }
      const next = prev.slice();
      next.splice(lo, 0, item);
      return next;
    });

    // Khởi tạo màu rate = đúng gợi ý AI — PTG ghi đè sau bằng phím tắt/nút bấm. Khôi phục phiên:
    // ảnh PTG đã tự đổi màu lấy lại màu đã lưu (chỉ khi file không đổi từ lúc lưu).
    const flag = classifyCullingFlag(item.metrics, undefined, scoringConfigRef.current);
    aiFlagRef.current.set(path, flag);
    const saved = savedStateFor(activeRestoreRef.current, path, item.file.file);
    if (saved?.overridden) manualDecisionPathsRef.current.add(path);
    setDecisions((prev) => ({ ...prev, [path]: saved?.overridden ? saved.decision : flag }));
    if (saved && saved.rating > 0) setRatings((prev) => ({ ...prev, [path]: saved.rating }));
    if (saved?.label) setLabels((prev) => ({ ...prev, [path]: saved.label! }));
  }

  async function handleAnalyze(resume = false) {
    if (!scanResult || !albumId || abortRef.current || handoffInFlightRef.current) return;
    // RAW-only import: ảnh chỉ có RAW cũng được phân tích (preview nhúng / giải mã RAW).
    const primaryFiles = importItems.map((item) => item.primary);
    if (primaryFiles.length === 0) {
      setRunError("Thư mục không có ảnh JPG hay RAW nào để phân tích.");
      return;
    }

    setRunError(null);
    setHandoffError(null);
    setIsRunning(true);
    setProgress(null);
    const restore = !resume && matchedSession && restoreMatched ? matchedSession : null;
    if (!resume) {
      setItems([]);
      setDecisions({});
      setRatings({});
      setLabels({});
      setHistory(EMPTY_HISTORY);
      setSelectedPaths(new Set());
      setDecisionFilter("all");
      aiFlagRef.current = new Map();
      manualDecisionPathsRef.current = new Set();

      // Khôi phục phiên: áp preset + độ lệch giờ máy ảnh đã lưu TRƯỚC khi ảnh đầu tiên về.
      activeRestoreRef.current = restore;
      sessionStartedRef.current = true;
      lastViewedPathRef.current = restore?.lastViewedPath ?? null;
      setResumePath(restore?.lastViewedPath ?? null);
      if (restore) {
        const restoredPreset = getCullingPreset(restore.presetId);
        setPresetId(restoredPreset.id);
        scoringConfigRef.current = restoredPreset.config;
        setCameraOffsets(restore.cameraOffsets ?? {});
      }

      inputIndexRef.current = new Map();
    }
    const key = sessionKey(albumId, scanResult.folderName);
    const pairedRawByPath = new Map(
      importItems.map(({ primary, jpg, raw }) => [primary.relativePath, jpg ? raw?.file ?? null : null])
    );
    const pairedRawFile = (file: (typeof primaryFiles)[number]) =>
      pairedRawByPath.get(file.relativePath) ?? null;

    let stopped = false;
    abortRef.current = () => { stopped = true; };
    try {
      const cached = restore ? await loadCullAnalysis(key).catch(() => {
        setAnalysisSaveError(true);
        return undefined;
      }) : undefined;
      if (stopped || !mountedRef.current) return;
      const completedPaths = new Set(resume ? items.map((item) => item.file.relativePath) : []);
      const pending: number[] = [];
      primaryFiles.forEach((file, index) => {
        if (completedPaths.has(file.relativePath)) {
          inputIndexRef.current.set(file.relativePath, index);
          return;
        }
        const result = cached?.(file.relativePath, file.file, pairedRawFile(file));
        if (result) handleItem({ ...result, file }, index);
        else pending.push(index);
      });
      const restoredCount = primaryFiles.length - pending.length;
      if (pending.length === 0) return;

      const { promise, abort } = runCullingTestInWorker(pending.map((index) => primaryFiles[index]), {
        onProgress: (progress) => mountedRef.current && setProgress({
          ...progress,
          processed: progress.processed + restoredCount,
          total: primaryFiles.length,
        }),
        onItem: (item, index) => {
          if (mountedRef.current) handleItem(item, pending[index]);
          if (item.error) return;
          const { file, ...result } = item;
          void saveCullAnalysis(key, file.relativePath, file.file, pairedRawFile(file), result)
            .catch(() => {
              if (mountedRef.current) setAnalysisSaveError(true);
            });
        },
        pairedRawFile,
      });
      abortRef.current = abort;
      await promise;
    } catch (err) {
      setRunError(
        err instanceof Error ? err.message : "Lỗi không xác định khi phân tích ảnh"
      );
    } finally {
      if (mountedRef.current) setIsRunning(false);
      abortRef.current = null;
    }
  }

  function handleStopAnalyze() {
    abortRef.current?.();
  }

  const counts = useMemo(() => {
    let keep = 0;
    let reject = 0;
    let review = 0;
    for (const item of items) {
      const d = decisions[item.file.relativePath] ?? "yellow";
      if (d === "green") keep += 1;
      else if (d === "red") reject += 1;
      else review += 1;
    }
    return { keep, reject, review, total: items.length };
  }, [items, decisions]);

  // Danh sách ảnh nhập (cặp RAW+JPG / chỉ JPG / chỉ RAW) — khoá theo đường dẫn file chính.
  const { importItems, importItemByPath } = useMemo(() => {
    const items: readonly ImportItem[] = scanResult ? buildImportItems(scanResult.pairing) : [];
    return {
      importItems: items,
      importItemByPath: new Map(items.map((item) => [item.primary.relativePath, item])),
    };
  }, [scanResult]);
  const importSummary = useMemo(
    () => (scanResult ? summarizeImport(scanResult.pairing) : null),
    [scanResult]
  );

  const analyzedPaths = new Set(items.map((item) => item.file.relativePath));
  const remainingCount = importItems.filter(({ primary }) => !analyzedPaths.has(primary.relativePath)).length;

  // Bước 1.9 — mỗi ảnh đã duyệt kèm đủ file của nó (RAW + JPG, hoặc chỉ 1 trong 2) để hành
  // động sao chép/chuyển áp dụng trên cả cặp. Ảnh đã chuyển vào thư mục loại thì bỏ qua.
  const { keptPairs, rejectedPairs } = useMemo(() => {
    const kept: LocalPhotoActionPair[] = [];
    const rejected: LocalPhotoActionPair[] = [];
    for (const item of items) {
      const path = item.file.relativePath;
      if (movedPaths.has(path)) continue;
      const decision = decisions[path] ?? "yellow";
      const importItem = importItemByPath.get(path);
      const pair: LocalPhotoActionPair = {
        jpg: importItem ? importItem.jpg : item.file,
        raw: importItem?.raw ?? null,
      };
      if (decision === "green") kept.push(pair);
      else if (decision === "red") rejected.push(pair);
    }
    return { keptPairs: kept, rejectedPairs: rejected };
  }, [items, decisions, importItemByPath, movedPaths]);

  // Máy ảnh trong lượt Cull (theo EXIF) — >= 2 máy thì hiện bảng đồng bộ giờ.
  const cameras = useMemo(
    () =>
      summarizeCameras(
        items
          .filter((item) => !item.error)
          .map((item) => ({ camera: item.sceneSignals.camera, capturedAtMs: item.sceneSignals.capturedAtMs }))
      ),
    [items]
  );

  /** Giờ chụp đã đồng bộ theo độ lệch của máy; không có EXIF thì dùng giờ sửa file. */
  const itemTimestampMs = useCallback(
    (item: CullingTestItem) =>
      syncedTimestampMs(item.sceneSignals.capturedAtMs, cameraKeyOf(item.sceneSignals.camera), cameraOffsets) ??
      item.file.file.lastModified,
    [cameraOffsets]
  );

  // Đếm file đang nằm trong thư mục ảnh loại (kể cả từ các lần Cull trước).
  useEffect(() => {
    if (!scanResult) return;
    let cancelled = false;
    listQuarantine(scanResult.rootHandle)
      .then((files) => !cancelled && setQuarantineCount(files.length))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [scanResult]);

  const [localAction, setLocalAction] = useState<LocalActionState>({
    kind: "idle",
  });

  async function handleCopyKept() {
    if (!scanResult || keptPairs.length === 0) return;
    setLocalAction({ kind: "running", action: "copy", done: 0, total: countPairFiles(keptPairs) });
    try {
      const result = await copyKeptPairsToNewFolder(
        keptPairs,
        (p) => setLocalAction({ kind: "running", action: "copy", done: p.copiedFiles, total: p.totalFiles }),
        scanResult.rootHandle
      );
      if (!result) {
        setLocalAction({ kind: "idle" });
        return;
      }
      const notes = [
        result.skippedExisting > 0 ? `${result.skippedExisting} file đã có sẵn ở đích nên bỏ qua` : null,
        result.renamed.length > 0
          ? `${result.renamed.length} file trùng tên nhưng khác nội dung được lưu tên mới (không ghi đè): ${result.renamed.slice(0, 3).join("; ")}${result.renamed.length > 3 ? "…" : ""}`
          : null,
      ].filter(Boolean);
      setLocalAction({
        kind: "done",
        action: "copy",
        message: `Đã sao chép sang thư mục "${result.folderName}" (${result.copiedFiles} file).${notes.length ? ` ${notes.join(". ")}.` : ""}`,
      });
    } catch (err) {
      setLocalAction({
        kind: "error",
        action: "copy",
        message: err instanceof Error ? err.message : "Sao chép thất bại",
      });
    }
  }

  // Bảo vệ file gốc: ảnh "loại" không bị xoá mà chuyển vào _LensProof_Loai/ trong thư mục gốc.
  async function handleQuarantineRejected() {
    if (!scanResult || rejectedPairs.length === 0) return;
    const fileCount = countPairFiles(rejectedPairs);
    const confirmed = window.confirm(
      `Chuyển ${fileCount} file của ${rejectedPairs.length} ảnh bị loại vào thư mục "${QUARANTINE_FOLDER_NAME}" trong thư mục gốc?\n\n` +
        `File không bị xoá hay sửa — khôi phục lại được bất cứ lúc nào.`
    );
    if (!confirmed) return;

    const pairs = rejectedPairs;
    setLocalAction({ kind: "running", action: "quarantine", done: 0, total: fileCount });
    try {
      const result = await moveRejectedToQuarantine(scanResult.rootHandle, pairs, (p) =>
        setLocalAction({ kind: "running", action: "quarantine", done: p.done, total: p.total })
      );
      setMovedPaths((prev) => {
        const next = new Set(prev);
        for (const pair of pairs) next.add((pair.jpg ?? pair.raw)!.relativePath);
        return next;
      });
      setQuarantineCount((n) => n + result.movedFiles);
      setLocalAction({
        kind: "done",
        action: "quarantine",
        message: `Đã chuyển ${result.movedFiles} file vào thư mục "${result.folderName}". Loại nhầm thì bấm "Khôi phục".`,
      });
    } catch (err) {
      const remaining = await listQuarantine(scanResult.rootHandle).catch(() => null);
      if (remaining) setQuarantineCount(remaining.length);
      setLocalAction({
        kind: "error",
        action: "quarantine",
        message:
          (err instanceof Error ? err.message : "Chuyển file thất bại") +
          " — một phần file có thể đã được chuyển; không file nào bị xoá.",
      });
    }
  }

  async function handleRestoreQuarantine() {
    if (!scanResult) return;
    setLocalAction({ kind: "running", action: "restore", done: 0, total: quarantineCount });
    try {
      const result = await restoreFromQuarantine(scanResult.rootHandle, undefined, (p) =>
        setLocalAction({ kind: "running", action: "restore", done: p.done, total: p.total })
      );
      setQuarantineCount(result.conflicts.length);
      const refreshed = result.restoredFiles > 0 && items.length === 0
        ? await scanLocalPhotoFolder(scanResult.rootHandle).catch(() => null)
        : null;
      if (refreshed) setScanResult(refreshed);
      setLocalAction({
        kind: "done",
        action: "restore",
        message:
          `Đã khôi phục ${result.restoredFiles} file về đúng chỗ cũ.` +
          (refreshed ? "" : " Chọn lại thư mục để phân tích các ảnh đã khôi phục.") +
          (result.conflicts.length > 0
            ? ` ${result.conflicts.length} file giữ lại trong thư mục ảnh loại vì chỗ cũ đã có file cùng tên.`
            : ""),
      });
    } catch (err) {
      const remaining = await listQuarantine(scanResult.rootHandle).catch(() => null);
      if (remaining) setQuarantineCount(remaining.length);
      setLocalAction({
        kind: "error",
        action: "restore",
        message: err instanceof Error ? err.message : "Khôi phục thất bại",
      });
    }
  }

  async function handleEmptyQuarantine() {
    if (!scanResult || quarantineCount === 0) return;
    const confirmed = window.confirm(
      `Xoá VĨNH VIỄN ${quarantineCount} file trong thư mục "${QUARANTINE_FOLDER_NAME}"?\n\n` +
        `Hành động này KHÔNG THỂ HOÀN TÁC — chỉ làm khi chắc chắn không cần khôi phục ảnh nào.`
    );
    if (!confirmed) return;
    setLocalAction({ kind: "running", action: "empty", done: 0, total: quarantineCount });
    try {
      const removed = await emptyQuarantine(scanResult.rootHandle);
      setQuarantineCount(0);
      setLocalAction({ kind: "done", action: "empty", message: `Đã xoá hẳn ${removed} file ảnh loại.` });
    } catch (err) {
      setLocalAction({
        kind: "error",
        action: "empty",
        message: err instanceof Error ? err.message : "Xoá thư mục ảnh loại thất bại",
      });
    }
  }

  // Bước 1.7 — gom scene (buổi chụp) theo thời gian EXIF + đổi khung hình lớn, và burst
  // (chụp cách nhau <= 1.2s + bố cục giống nhau), để hiển thị "Theo buổi chụp". Mỗi burst
  // được chấm điểm và chọn best pick (burstScoring.ts) — ảnh đại diện của cụm.
  const { scenes, analysisByPath } = useMemo<{
    scenes: SceneGroup[];
    analysisByPath: Map<string, PhotoAnalysisResult>;
  }>(() => {
    if (items.length === 0) return { scenes: [], analysisByPath: new Map() };
    const grouping = groupScenesAndBursts(
      items.map((item) => ({
        id: item.file.relativePath,
        timestampMs: itemTimestampMs(item),
        timestampSource: item.sceneSignals.timestampSource,
        histogram: item.sceneSignals.histogram,
        hash: item.metrics.hash,
        signature: item.sceneSignals.signature,
      }))
    );
    const byPath = new Map(items.map((item) => [item.file.relativePath, item]));
    const analysisByPath = scoreBursts(
      items.map((item) => ({
        photoId: item.file.relativePath,
        burstGroupId: String(grouping.burstId.get(item.file.relativePath) ?? -1),
        metrics: item.metrics,
      })),
      scoringConfig
    );

    const sceneItemsById = new Map<number, CullingTestItem[]>();
    for (const path of grouping.order) {
      const item = byPath.get(path);
      const sceneId = grouping.sceneId.get(path);
      if (!item || sceneId === undefined) continue;
      if (!sceneItemsById.has(sceneId)) sceneItemsById.set(sceneId, []);
      sceneItemsById.get(sceneId)!.push(item);
    }

    const sceneGroups = Array.from(sceneItemsById.entries()).map(([sceneId, sceneItems]) => {
      const burstItemsById = new Map<number, CullingTestItem[]>();
      for (const item of sceneItems) {
        const burstId = grouping.burstId.get(item.file.relativePath);
        if (burstId === undefined) continue;
        if (!burstItemsById.has(burstId)) burstItemsById.set(burstId, []);
        burstItemsById.get(burstId)!.push(item);
      }
      const bursts: BurstGroup[] = Array.from(burstItemsById.entries()).map(
        ([burstId, burstItems]) => ({
          burstId,
          items: burstItems,
          representative:
            burstItems.find(
              (it) => analysisByPath.get(it.file.relativePath)?.is_best_pick
            ) ?? burstItems[0],
        })
      );
      const timestamps = sceneItems.map(itemTimestampMs);
      return {
        sceneId,
        items: sceneItems,
        bursts,
        startMs: Math.min(...timestamps),
        endMs: Math.max(...timestamps),
      };
    });
    return { scenes: sceneGroups, analysisByPath };
  }, [items, itemTimestampMs, scoringConfig]);

  // Bước UI — tra cứu nhanh cảnh/cụm chứa ảnh đang xem, để hiện đúng ngữ cảnh thật (không
  // bịa tên cảnh) ở header và dải phim review, dựa trên đúng dữ liệu gom nhóm ở `scenes`.
  const sceneAndBurstByPath = useMemo(() => {
    const map = new Map<
      string,
      { sceneIndex: number; scene: SceneGroup; burst: BurstGroup | null }
    >();
    scenes.forEach((scene, sceneIndex) => {
      for (const burst of scene.bursts) {
        const burst_ = burst.items.length > 1 ? burst : null;
        for (const item of burst.items) {
          map.set(item.file.relativePath, { sceneIndex, scene, burst: burst_ });
        }
      }
    });
    return map;
  }, [scenes]);

  // Phân tích xong -> chấm lại màu gợi ý theo chùm burst (độ mở mắt so tương đối giữa các
  // khung, burstScoring.ts). Trong lúc chạy chùm chưa đủ ảnh nên giữ màu chấm độc lập.
  useEffect(() => {
    if (isRunning || analysisByPath.size === 0) return;
    const updates: { path: string; oldFlag: CullingFlag | undefined; flag: CullingFlag }[] = [];
    for (const item of items) {
      const path = item.file.relativePath;
      const flag = classifyCullingFlag(item.metrics, analysisByPath.get(path), scoringConfig);
      const oldFlag = aiFlagRef.current.get(path);
      if (oldFlag !== flag) {
        updates.push({ path, oldFlag, flag });
        aiFlagRef.current.set(path, flag);
      }
    }
    if (updates.length === 0) return;
    setDecisions((prev) => {
      const next = { ...prev };
      for (const { path, oldFlag, flag } of updates) {
        // PTG đã tự đổi màu ảnh này -> giữ quyết định của PTG.
        if (prev[path] === oldFlag && !manualDecisionPathsRef.current.has(path)) next[path] = flag;
      }
      return next;
    });
  }, [isRunning, analysisByPath, items, scoringConfig]);

  // --- Sprint 2: thao tác của PTG (màu/sao/nhãn) đi qua 1 cửa để ghi lịch sử Undo/Redo ---
  const applyEdits = useCallback((edits: CullEdit[]) => {
    const decisionEdits = edits.filter((e) => e.field === "decision");
    const ratingEdits = edits.filter((e) => e.field === "rating");
    const labelEdits = edits.filter((e) => e.field === "label");
    if (decisionEdits.length > 0) {
      for (const edit of decisionEdits) {
        if (edit.afterOverride === true) manualDecisionPathsRef.current.add(edit.path);
        else if (edit.afterOverride === false) manualDecisionPathsRef.current.delete(edit.path);
      }
      setDecisions((prev) => {
        const next = { ...prev };
        for (const edit of decisionEdits) {
          next[edit.path] = edit.afterOverride === false
            ? aiFlagRef.current.get(edit.path) ?? edit.after
            : edit.after;
        }
        return next;
      });
    }
    if (ratingEdits.length > 0) {
      setRatings((prev) => {
        const next = { ...prev };
        for (const edit of ratingEdits) {
          if (edit.after > 0) next[edit.path] = edit.after;
          else delete next[edit.path];
        }
        return next;
      });
    }
    if (labelEdits.length > 0) {
      setLabels((prev) => {
        const next = { ...prev };
        for (const edit of labelEdits) {
          if (edit.after) next[edit.path] = edit.after;
          else delete next[edit.path];
        }
        return next;
      });
    }
  }, []);

  function commitEdits(edits: CullEdit[]) {
    if (handoffInFlightRef.current) return;
    const step = effectiveEdits(edits);
    if (step.length === 0) return;
    applyEdits(step);
    setHistory((prev) => recordStep(prev, step));
  }

  function setDecisionFor(paths: string[], decision: Decision) {
    commitEdits(
      paths.map((path) => ({
        path,
        field: "decision",
        before: decisions[path] ?? "yellow",
        after: decision,
        beforeOverride: manualDecisionPathsRef.current.has(path),
        afterOverride: true,
      }))
    );
  }

  function setRatingFor(paths: string[], rating: number) {
    commitEdits(paths.map((path) => ({ path, field: "rating", before: ratings[path] ?? 0, after: rating })));
  }

  function setLabelFor(paths: string[], label: ColorLabel | null) {
    commitEdits(paths.map((path) => ({ path, field: "label", before: labels[path] ?? null, after: label })));
  }

  function handleUndo() {
    if (handoffInFlightRef.current) return;
    const result = undoStep(history);
    if (!result) return;
    applyEdits(result.apply);
    setHistory(result.history);
  }

  function handleRedo() {
    if (handoffInFlightRef.current) return;
    const result = redoStep(history);
    if (!result) return;
    applyEdits(result.apply);
    setHistory(result.history);
  }

  // Phím tắt Undo/Redo toàn trang (lưới, màn hình duyệt, So sánh/Survey): ⌘/Ctrl+Z,
  // ⌘/Ctrl+Shift+Z hoặc Ctrl+Y. Đọc hàm mới nhất qua ref nên không phải đăng ký lại listener.
  const undoKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    undoKeyRef.current = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || isTypingTarget(e.target)) return;
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if ((key === "z" && e.shiftKey) || key === "y") {
        e.preventDefault();
        handleRedo();
      }
    };
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => undoKeyRef.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  // Lưu theo nhịp cố định để kết quả worker trả liên tục không hoãn lưu vô hạn.
  function flushSessionSave() {
    if (sessionSaveTimerRef.current !== null) window.clearTimeout(sessionSaveTimerRef.current);
    sessionSaveTimerRef.current = null;
    const save = pendingSessionSaveRef.current;
    pendingSessionSaveRef.current = null;
    save?.();
  }

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushSessionSave();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", flushSessionSave);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", flushSessionSave);
      flushSessionSave();
    };
  }, []);

  const sessionStartedRef = useRef(false);
  useEffect(() => {
    if (!albumId || !scanResult || !sessionStartedRef.current) return;
    pendingSessionSaveRef.current = () => {
      const base = activeRestoreRef.current;
      // Giữ lại trạng thái đã lưu của ảnh CHƯA phân tích lại trong lượt này (dừng giữa chừng).
      const photos: Record<string, SavedPhotoState> = { ...(base?.photos ?? {}) };
      for (const item of items) {
        const path = item.file.relativePath;
        const decision = decisions[path] ?? "yellow";
        photos[path] = {
          size: item.file.file.size,
          lastModified: item.file.file.lastModified,
          decision,
          overridden: manualDecisionPathsRef.current.has(path) || decision !== aiFlagRef.current.get(path),
          rating: ratings[path] ?? 0,
          label: labels[path] ?? null,
        };
      }
      const session: SavedCullSession = {
        key: sessionKey(albumId, scanResult.folderName),
        albumId,
        folderName: scanResult.folderName,
        savedAt: Date.now(),
        presetId,
        cameraOffsets,
        photos,
        lastViewedPath: lastViewedPathRef.current,
        rootHandle: scanResult.rootHandle,
      };
      activeRestoreRef.current = session;
      sessionWriteRef.current = sessionWriteRef.current.then(async () => {
        try {
          const saved = await saveCullSession(session);
          setSessionSaveError(false);
          if (activeRestoreRef.current?.key === saved.key) setSessionSavedAt(saved.savedAt);
          setSavedSessions((prev) => [saved, ...prev.filter((s) => s.key !== saved.key)]);
        } catch {
          setSessionSaveError(true);
        }
      });
    };
    if (items.length === 0 || !isRunning) flushSessionSave();
    else sessionSaveTimerRef.current ??= window.setTimeout(flushSessionSave, 500);
  }, [albumId, scanResult, items, decisions, ratings, labels, presetId, cameraOffsets, reviewPath, isRunning]);

  // Lưu thao tác của người dùng ngay cả khi worker vẫn đang trả kết quả.
  useEffect(() => {
    flushSessionSave();
  }, [history, reviewPath]);

  // Bug fix — thứ tự ảnh khi duyệt (mở/Trước/Sau trong review) phải khớp với thứ tự ĐANG
  // HIỂN THỊ trên lưới, không phải thứ tự `items` gốc (thứ tự worker xử lý xong từng ảnh —
  // có thể khác thứ tự thời gian chụp). Ở chế độ "Theo buổi chụp", lưới hiển thị theo
  // scene -> burst -> item (đã sắp theo thời gian trong `scenes` ở trên); ở "Lưới phẳng" thì
  // giữ nguyên thứ tự `items`. Trước đây review dùng thẳng `items`/`pathToIndex` theo thứ tự
  // gốc nên bấm vào 1 ảnh trong lưới "Theo buổi chụp" rồi bấm Tiếp/Trước sẽ nhảy sang ảnh
  // không liền kề trên màn hình.
  const matchesFilter = useCallback(
    (item: CullingTestItem) => {
      if (decisionFilter === "all") return true;
      const path = item.file.relativePath;
      return (filterSnapshot[path] ?? decisions[path] ?? "yellow") === decisionFilter;
    },
    [decisionFilter, filterSnapshot, decisions]
  );

  function selectDecisionFilter(filter: Decision | "all") {
    setFilterSnapshot(decisions);
    setDecisionFilter(filter);
  }

  const displayOrderItems = useMemo<CullingTestItem[]>(() => {
    if (viewMode === "flat") return items.filter(matchesFilter);
    const result: CullingTestItem[] = [];
    for (const scene of scenes) {
      for (const burst of scene.bursts) {
        result.push(...burst.items.filter(matchesFilter));
      }
    }
    return result;
  }, [viewMode, items, scenes, matchesFilter]);

  const pathToIndex = useMemo(() => {
    const map = new Map<string, number>();
    displayOrderItems.forEach((item, index) => map.set(item.file.relativePath, index));
    return map;
  }, [displayOrderItems]);
  const reviewIndex = reviewPath === null ? null : pathToIndex.get(reviewPath) ?? null;

  function toggleBurst(burstId: number) {
    setExpandedBursts((prev) => {
      const next = new Set(prev);
      if (next.has(burstId)) next.delete(burstId);
      else next.add(burstId);
      return next;
    });
  }

  function rejectRestOfBurst(burst: BurstGroup) {
    setDecisionFor(
      burst.items.filter((item) => item !== burst.representative).map((item) => item.file.relativePath),
      "red"
    );
  }

  // Zoom kiểu Narrative Select — cuộn chuột/trackpad để phóng to mượt dần quanh đúng vị trí
  // con trỏ (không giật cấp tới thẳng 1 mức), kéo để pan khi đang zoom, nhấp đúp để nhảy
  // nhanh tới 100% thật (1 pixel ảnh gốc = 1 pixel màn hình) hoặc thoát zoom. Bản preview
  // (~2000px) không đủ chi tiết thật để soi nét — chỉ khi zoom mới tải file gốc qua object
  // URL (rẻ vì là file local, không phải tải mạng), huỷ ngay khi zoom ra/đổi ảnh.
  const REVIEW_MIN_SCALE = 1;
  const [zoomTransform, setReviewZoom] = useState<{
    scale: number;
    maxScale: number;
    path: string;
    tx: number;
    ty: number;
  } | null>(null);
  const [zoomFullSrc, setZoomFullSrc] = useState<string | null>(null);
  const zoomFullSrcRef = useRef<string | null>(null);
  const reviewImageContainerRef = useRef<HTMLDivElement>(null);
  // Tỉ lệ zoom tương ứng đúng 100% thật (native), chỉ biết được sau khi ảnh gốc load xong.
  const pendingZoomAnchorRef = useRef<{
    rect: DOMRect;
    clickX: number;
    clickY: number;
    targetScale?: number;
  } | null>(null);
  const zoomDragRef = useRef<{
    startX: number;
    startY: number;
    originTx: number;
    originTy: number;
  } | null>(null);
  const [isZoomDragging, setIsZoomDragging] = useState(false);
  const reviewZoomRef = useRef<typeof zoomTransform>(null);
  useEffect(() => {
    reviewZoomRef.current = zoomTransform;
  }, [zoomTransform]);

  const exitReviewZoom = useCallback(() => {
    setReviewZoom(null);
    setZoomFullSrc(null);
    setIsZoomDragging(false);
    pendingZoomAnchorRef.current = null;
    zoomDragRef.current = null;
    if (zoomFullSrcRef.current) {
      URL.revokeObjectURL(zoomFullSrcRef.current);
      zoomFullSrcRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    if (zoomFullSrcRef.current) URL.revokeObjectURL(zoomFullSrcRef.current);
  }, []);

  const selectReviewIndex = useCallback((index: number | null) => {
    exitReviewZoom();
    const path = index === null ? null : displayOrderItems[index]?.file.relativePath ?? null;
    if (path !== null) lastViewedPathRef.current = path;
    setReviewPath(path);
  }, [displayOrderItems, exitReviewZoom]);

  const moveTo = useCallback(
    (startIndex: number, direction: 1 | -1) => {
      let idx = startIndex;
      while (idx >= 0 && idx < displayOrderItems.length) {
        const path = displayOrderItems[idx].file.relativePath;
        const decision = decisions[path] ?? "yellow";
        // Đang lọc riêng ảnh Loại thì không bỏ qua ảnh loại — nếu không sẽ không duyệt được.
        if (!autoSkipFlagged || decisionFilter === "red" || decision !== "red") {
          selectReviewIndex(idx);
          return;
        }
        idx += direction;
      }
      // Không còn ảnh hợp lệ theo hướng này (đã hết hoặc toàn bộ còn lại đều bị loại) — giữ nguyên vị trí.
    },
    [displayOrderItems, decisions, autoSkipFlagged, decisionFilter, selectReviewIndex]
  );

  function decideCurrent(decision: Decision) {
    if (reviewIndex === null) return;
    const path = displayOrderItems[reviewIndex].file.relativePath;
    setDecisionFor([path], decision);
    moveTo(reviewIndex + 1, 1);
  }

  // Sprint 2 — mở So sánh/Survey. Nhóm ảnh (pool) quyết định ←/→ đi qua những ảnh nào.
  function openCompareView(mode: CompareMode, poolItems: CullingTestItem[], initialPaths: string[]) {
    const poolPaths = poolItems.map((item) => item.file.relativePath);
    if (poolPaths.length < 2) return;
    setCompareView({ mode, poolPaths, initialPaths });
  }

  /** Từ màn hình duyệt 1 ảnh: C = so ảnh đang xem với ảnh kế tiếp; N = survey cả chùm burst
   * chứa ảnh đang xem (không thuộc chùm nào thì ảnh đang xem + 3 ảnh tiếp theo). */
  function openCompareFromReview(mode: CompareMode) {
    if (reviewIndex === null) return;
    const current = displayOrderItems[reviewIndex];
    const path = current.file.relativePath;
    const burst = sceneAndBurstByPath.get(path)?.burst;
    if (mode === "compare") {
      const pool = burst ? burst.items : displayOrderItems;
      const index = pool.indexOf(current);
      const candidate = pool[index + 1] ?? pool[index - 1];
      if (candidate) openCompareView("compare", pool, [path, candidate.file.relativePath]);
      return;
    }
    const pool = burst ? burst.items : displayOrderItems.slice(reviewIndex, reviewIndex + 4);
    openCompareView("survey", pool, pool.slice(0, SURVEY_MAX).map((item) => item.file.relativePath));
  }



  // Bước 2.3 (nền) — trước khi điều hướng sang upload, materialize scenes/burst_clusters đã
  // gom ở Bước 1.7 (hiện chỉ là id tạm trong state của trang này) thành row thật trên BE, để
  // mỗi ảnh "giữ" upload kèm đúng scene_id/burst_cluster_id/is_best_in_cluster — cho phép
  // Client Portal nhận diện ảnh cùng cụm (công cụ so sánh song song, Bước 2.3).
  async function handleContinueToUpload() {
    if (!albumId || isRunning || abortRef.current || handoffInFlightRef.current ||
        localAction.kind === "running" || counts.keep === 0) return;
    if (remainingCount > 0 && !window.confirm(
      `Còn ${remainingCount} ảnh chưa phân tích. Chỉ đưa các ảnh đang được đánh dấu Giữ vào hàng đợi?`
    )) return;

    handoffInFlightRef.current = true;
    setPreparingUpload(true);
    setHandoffError(null);
    try {
      const { sceneIdMap, burstIdMap } = await saveCullGrouping(albumId, scenes.map((scene) => ({
        sceneId: scene.sceneId,
        startedAt: new Date(scene.startMs).toISOString(),
        endedAt: new Date(scene.endMs).toISOString(),
        bursts: scene.bursts.map((burst) => ({
          burstId: burst.burstId,
          paths: burst.items.map((item) => item.file.relativePath),
        })),
      })));
      if (!mountedRef.current) return;

      const groupingByPath = new Map<
        string,
        { localSceneId: number; localBurstId: number; isBest: boolean }
      >();
      for (const scene of scenes) {
        for (const burst of scene.bursts) {
          for (const item of burst.items) {
            groupingByPath.set(item.file.relativePath, {
              localSceneId: scene.sceneId,
              localBurstId: burst.burstId,
              isBest: item === burst.representative,
            });
          }
        }
      }

      // Upload theo thứ tự chụp (buổi chụp -> cụm burst -> ảnh) — ảnh đầu buổi lên Drive trước.
      // Kèm kết quả AI đã có để BE lưu và để bước chuẩn bị upload dùng lại hộp khuôn mặt (cắt
      // khuôn mặt cho Face Search) thay vì dò lại.
      const keptUploadItems: UploadQueueItem[] = scenes
        .flatMap((scene) => scene.bursts.flatMap((burst) => burst.items))
        .filter(
          (item) =>
            (decisions[item.file.relativePath] ?? "yellow") === "green" && !movedPaths.has(item.file.relativePath)
        )
        .map((item) => {
          const path = item.file.relativePath;
          const grouping = groupingByPath.get(path);
          const { eyeStatus } = item.metrics;
          const pairedRaw = importItemByPath.get(path)?.raw ?? null;
          return {
            // File chính: JPG, hoặc chính file RAW với ảnh RAW-only.
            file: item.file.file,
            // Sprint 3 — RAW cùng cặp (album lưu RAW) + handle để tiếp tục upload sau khi tải lại trang.
            rawFile: pairedRaw && pairedRaw !== item.file ? pairedRaw.file : undefined,
            handle: item.file.handle,
            rawHandle: pairedRaw && pairedRaw !== item.file ? pairedRaw.handle : undefined,
            rootHandle: scanResult?.rootHandle,
            cameraOffsetSeconds: cameraOffsets[cameraKeyOf(item.sceneSignals.camera)] ?? 0,
            sceneId: grouping ? sceneIdMap.get(grouping.localSceneId) : undefined,
            burstClusterId: grouping ? burstIdMap.get(grouping.localBurstId) : undefined,
            isBestInCluster: grouping?.isBest ?? false,
            // Ảnh phân tích lỗi không có kết quả dò mặt — để bước chuẩn bị upload tự dò.
            faceBoxes: item.error ? undefined : item.metrics.faces.map((face) => face.box),
            sharpnessScore: item.error
              ? undefined
              : Math.round(scorePhoto(item.metrics, false, scoringConfig).focus * 100),
            eyeStatus: item.error || eyeStatus === "no_face" ? undefined : eyeStatus,
            cullingFlag: item.error
              ? undefined
              : classifyCullingFlag(item.metrics, analysisByPath.get(path), scoringConfig),
          };
        });

      navigate(`/admin/albums/${albumId}`, { state: { keptUploadItems } });
    } catch {
      if (mountedRef.current) {
        setHandoffError("Không lưu được nhóm ảnh. Kiểm tra kết nối rồi bấm Tiếp tục upload để thử lại.");
      }
    } finally {
      handoffInFlightRef.current = false;
      if (mountedRef.current) setPreparingUpload(false);
    }
  }

  // Bước hiệu năng — đo bề rộng vùng lưới để tự tính số cột (thay Tailwind grid-cols-*
  // breakpoint) và bề rộng mỗi ô, dùng cho cả layout hàng (flex) lẫn ước lượng chiều cao
  // hàng khi virtualize. Dùng ref dạng callback (thay vì useRef + effect deps rỗng) vì div
  // này chỉ mount SAU KHI có ảnh đầu tiên (`items.length > 0`) — effect deps rỗng sẽ chạy
  // ngay lúc component mount, khi div đó còn chưa tồn tại, nên ResizeObserver không bao giờ
  // được gắn và bề rộng mãi mãi bằng 0 (mọi ô ảnh co về 0px, chỉ còn chấm cờ AI nổi lên).
  const [gridContainerNode, setGridContainerNode] = useState<HTMLDivElement | null>(null);
  const [gridContainerWidth, setGridContainerWidth] = useState(0);
  useEffect(() => {
    if (!gridContainerNode) return;
    const observer = new ResizeObserver((entries) => {
      setGridContainerWidth(entries[0].contentRect.width);
    });
    observer.observe(gridContainerNode);
    return () => observer.disconnect();
  }, [gridContainerNode]);
  const columns = useGridColumnCount(gridContainerWidth);
  const itemSize =
    gridContainerWidth > 0
      ? (gridContainerWidth - GRID_GAP_PX * (columns - 1)) / columns
      : 0;
  const rowHeight = itemSize > 0 ? itemSize + GRID_GAP_PX : 160;

  // Bước hiệu năng — gom thẻ ảnh thành các hàng cố định `columns` ô/hàng (lưới phẳng), hoặc
  // xen kẽ header buổi chụp + khối burst mở rộng (theo buổi chụp), để virtualize theo hàng
  // thay vì mount hết toàn bộ ảnh trong 1 lưới CSS như trước.
  const gridRows = useMemo<GridRow[]>(() => {
    if (columns <= 0) return [];

    function chunkCards(cards: GridCard[], keyPrefix: string): GridRow[] {
      const rows: GridRow[] = [];
      for (let i = 0; i < cards.length; i += columns) {
        rows.push({
          key: `${keyPrefix}-${i}`,
          kind: "cards",
          cards: cards.slice(i, i + columns),
        });
      }
      return rows;
    }

    const toItemCard = (item: CullingTestItem): GridCard => ({
      kind: "item",
      key: item.file.relativePath,
      item,
    });

    if (viewMode === "flat") {
      return chunkCards(items.filter(matchesFilter).map(toItemCard), "flat");
    }

    const rows: GridRow[] = [];
    if (decisionFilter !== "all") {
      // Đang lọc: trải phẳng ảnh khớp bộ lọc theo từng buổi chụp, không gộp chùm burst (ảnh
      // đại diện của chùm có thể không khớp bộ lọc).
      for (const scene of scenes) {
        const matched = scene.bursts.flatMap((burst) => burst.items.filter(matchesFilter));
        if (matched.length === 0) continue;
        rows.push({ key: `scene-${scene.sceneId}`, kind: "sceneHeader", scene });
        rows.push(...chunkCards(matched.map(toItemCard), `scene-${scene.sceneId}-filtered`));
      }
      return rows;
    }

    for (const scene of scenes) {
      rows.push({ key: `scene-${scene.sceneId}`, kind: "sceneHeader", scene });
      let pending: GridCard[] = [];
      let flushCount = 0;
      const flushPending = () => {
        if (pending.length === 0) return;
        rows.push(
          ...chunkCards(pending, `scene-${scene.sceneId}-${flushCount}`)
        );
        flushCount += 1;
        pending = [];
      };
      for (const burst of scene.bursts) {
        if (burst.items.length === 1) {
          pending.push({
            kind: "item",
            key: burst.items[0].file.relativePath,
            item: burst.items[0],
          });
          continue;
        }
        if (!expandedBursts.has(burst.burstId)) {
          pending.push({
            kind: "burstCollapsed",
            key: `burst-${burst.burstId}`,
            burst,
          });
          continue;
        }
        flushPending();
        rows.push({
          key: `burst-expanded-${burst.burstId}`,
          kind: "burstExpanded",
          burst,
        });
      }
      flushPending();
    }
    return rows;
  }, [viewMode, items, scenes, expandedBursts, columns, decisionFilter, matchesFilter]);

  const rowVirtualizer = useWindowVirtualizer({
    count: gridRows.length,
    estimateSize: (index) => {
      const row = gridRows[index];
      if (!row) return rowHeight;
      if (row.kind === "sceneHeader") return 44;
      if (row.kind === "burstExpanded") {
        return (
          rowHeight * Math.ceil(row.burst.items.length / columns) + 56
        );
      }
      return rowHeight;
    },
    overscan: 3,
  });

  function renderPhotoCard(
    item: CullingTestItem,
    opts: { isRepresentative?: boolean } = {}
  ) {
    const path = item.file.relativePath;
    const index = pathToIndex.get(path);
    const flag = classifyCullingFlag(item.metrics, analysisByPath.get(path), scoringConfig);
    const decision = decisions[path] ?? "yellow";
    // Chỉ hiện chấm gợi ý AI (góc trái) khi PTG đã ghi đè khác với gợi ý ban đầu — tránh lặp
    // lại cùng 1 màu 2 lần ở đa số ảnh (đa số ảnh chưa đổi thì màu rate = đúng gợi ý AI rồi).
    const overridden = decision !== flag;
    const rating = ratings[path] ?? 0;
    const label = labels[path];
    const isSelected = selectedPaths.has(path);
    return (
      <button
        type="button"
        onClick={(e) => {
          // ⌘/Ctrl/Shift + nhấp: chọn nhiều ảnh để So sánh/Survey; nhấp thường: mở duyệt.
          if (e.metaKey || e.ctrlKey || e.shiftKey) {
            togglePathSelected(path);
            return;
          }
          if (index !== undefined) selectReviewIndex(index);
        }}
        title="Nhấp để duyệt · ⌘/Ctrl + nhấp để chọn so sánh"
        className={`group relative block w-full overflow-hidden rounded-lg bg-zinc-900 transition-transform hover:z-10 hover:scale-[1.03] ${
          isSelected ? "ring-[3px] ring-indigo-400" : "ring-1 ring-white/10 hover:ring-indigo-400"
        }`}
      >
        {thumbnails[path] && (
          <img
            src={thumbnails[path]}
            alt={path}
            width={400}
            height={400}
            loading="lazy"
            decoding="async"
            className="aspect-square h-auto w-full object-cover"
          />
        )}
        {overridden && (
          <span
            title={`AI gợi ý: ${FLAG_LABEL[flag]}`}
            className={`absolute left-2 top-2 h-2.5 w-2.5 rounded-full ring-2 ring-black/50 ${FLAG_DOT[flag]}`}
          />
        )}
        {opts.isRepresentative && (
          <span className="absolute bottom-2 left-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] tracking-wider text-indigo-300">
            ★ Đại diện
          </span>
        )}
        <span
          className={`absolute right-2 top-2 rounded px-1.5 py-0.5 text-[10px] font-medium ${DECISION_BADGE[decision]}`}
        >
          {DECISION_LABEL[decision]}
        </span>
        {label && (
          <span
            title={`Nhãn ${LABEL_NAME[label]}`}
            className={`absolute inset-y-0 left-0 w-1 ${LABEL_SWATCH[label]}`}
          />
        )}
        {isSelected && (
          <span className="absolute left-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-indigo-500 text-[11px] font-bold text-white">
            ✓
          </span>
        )}
        <span className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-1 bg-gradient-to-t from-[rgba(19,19,19,0.9)] to-transparent px-2 py-1.5 text-left font-mono text-[11px] tracking-wider text-zinc-100">
          <span className="truncate">{item.file.file.name}</span>
          {rating > 0 && <span className="shrink-0 text-amber-300">{"★".repeat(rating)}</span>}
        </span>
      </button>
    );
  }

  function togglePathSelected(path: string) {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  /** Ảnh đang chọn trên lưới, theo đúng thứ tự hiển thị. */
  const selectedItems = useMemo(() => {
    const ordered = displayOrderItems.filter((item) => selectedPaths.has(item.file.relativePath));
    // Ảnh đã chọn nhưng đang bị bộ lọc ẩn vẫn tính, xếp sau.
    const shown = new Set(ordered);
    return [...ordered, ...items.filter((item) => selectedPaths.has(item.file.relativePath) && !shown.has(item))];
  }, [displayOrderItems, items, selectedPaths]);

  function renderGridCard(card: GridCard) {
    if (card.kind === "item") {
      return (
        <div key={card.key} className="shrink-0" style={{ width: itemSize || undefined }}>
          {renderPhotoCard(card.item)}
        </div>
      );
    }
    return (
      <div
        key={card.key}
        className="relative shrink-0"
        style={{ width: itemSize || undefined }}
      >
        {renderPhotoCard(card.burst.representative, { isRepresentative: true })}
        <button
          type="button"
          onClick={() => toggleBurst(card.burst.burstId)}
          className="absolute bottom-9 left-2 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] tracking-wider text-zinc-100 hover:bg-black/90"
        >
          +{card.burst.items.length - 1} ảnh giống
        </button>
      </div>
    );
  }

  const currentItem = reviewIndex !== null ? displayOrderItems[reviewIndex] : null;


  const currentContext = currentItem
    ? sceneAndBurstByPath.get(currentItem.file.relativePath)
    : undefined;

  // Bước hiệu năng — chỉ đổi ảnh hiển thị SAU KHI đã decode xong bản preview mới (thay vì
  // đổi src ngay rồi để trình duyệt decode lúc paint), tránh khựng/giật khi chuyển ảnh
  // liên tục. Ảnh đang hiện giữ nguyên cho tới khi ảnh mới sẵn sàng, tạo cảm giác chuyển
  // mượt kiểu crossfade thay vì đổi khựng.
  const [readyPreviewSrc, setReadyPreviewSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!currentItem) return;
    const target = previews[currentItem.file.relativePath];
    if (!target) return;
    let cancelled = false;
    const img = new Image();
    img.src = target;
    const markReady = () => {
      if (!cancelled) setReadyPreviewSrc(target);
    };
    if (typeof img.decode === "function") {
      img.decode().then(markReady).catch(markReady);
    } else {
      img.onload = markReady;
    }
    return () => {
      cancelled = true;
    };
  }, [currentItem, previews]);

  const reviewZoom = zoomTransform?.path === currentItem?.file.relativePath ? zoomTransform : null;

  // Bước hiệu năng — prefetch + decode trước bản preview của ảnh liền kề (trước/sau) để khi
  // người dùng bấm phím điều hướng, ảnh gần như đã sẵn sàng trong cache decode của trình
  // duyệt thay vì phải tải/giải mã lại từ đầu.
  useEffect(() => {
    if (reviewIndex === null) return;
    [reviewIndex - 1, reviewIndex + 1].forEach((idx) => {
      const neighbor = displayOrderItems[idx];
      if (!neighbor) return;
      const src = previews[neighbor.file.relativePath];
      if (!src) return;
      const img = new Image();
      img.src = src;
      img.decode?.().catch(() => {});
    });
  }, [reviewIndex, displayOrderItems, previews]);

  function handleKeyDown(e: KeyboardEvent) {
    if (reviewIndex === null) return;
    if ((e.key === "Enter" || e.key === " ") &&
      e.target instanceof Element && e.target.closest("button, a[href], [role=button]")) return;
    switch (e.key) {
      case "ArrowRight":
      case "d":
      case "D":
        e.preventDefault();
        moveTo(reviewIndex + 1, 1);
        break;
      case "ArrowLeft":
      case "a":
      case "A":
        e.preventDefault();
        moveTo(reviewIndex - 1, -1);
        break;
      case "Enter":
      case " ":
      case "k":
      case "K":
        e.preventDefault();
        decideCurrent("green");
        break;
      case "y":
      case "Y":
        e.preventDefault();
        decideCurrent("yellow");
        break;
      case "x":
      case "X":
      case "Backspace":
        e.preventDefault();
        decideCurrent("red");
        break;
      case "s":
      case "S":
        e.preventDefault();
        setAutoSkipFlagged((prev) => !prev);
        break;
      case "Escape":
        e.preventDefault();
        if (reviewZoomRef.current) {
          exitReviewZoom();
        } else {
          selectReviewIndex(null);
        }
        break;
    }
  }

  const reviewKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    reviewKeyRef.current = (e: KeyboardEvent) => {
      if (reviewIndex === null || compareView) return;
      if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
      const path = displayOrderItems[reviewIndex]?.file.relativePath;
      if (path && /^[0-5]$/.test(e.key)) {
        e.preventDefault();
        setRatingFor([path], Number(e.key));
        return;
      }
      if (path && LABEL_KEYS[e.key]) {
        e.preventDefault();
        const label = LABEL_KEYS[e.key];
        setLabelFor([path], labels[path] === label ? null : label);
        return;
      }
      switch (e.key) {
        case "c":
        case "C":
          e.preventDefault();
          openCompareFromReview("compare");
          return;
        case "n":
        case "N":
          e.preventDefault();
          openCompareFromReview("survey");
          return;
      }
      handleKeyDown(e);
    };
  });

  useEffect(() => {
    if (reviewIndex === null) return;
    const listener = (e: KeyboardEvent) => reviewKeyRef.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [reviewIndex]);

  // Bắt đầu tải bản gốc + ghi lại điểm neo (vị trí con trỏ) để zoom quanh đúng điểm đó
  // ngay khi ảnh gốc load xong (handleZoomImageLoaded). targetScale bỏ trống = zoom tới
  // 100% thật (nhấp đúp); có giá trị = mức zoom vừa phải hơn (bắt đầu cuộn chuột để zoom).
  function beginZoom(clientX: number, clientY: number, targetScale?: number) {
    if (!currentItem || pendingZoomAnchorRef.current) return;
    const container = reviewImageContainerRef.current;
    if (!container) return;
    pendingZoomAnchorRef.current = {
      rect: container.getBoundingClientRect(),
      clickX: clientX,
      clickY: clientY,
      targetScale,
    };
    const url = URL.createObjectURL(currentItem.file.file);
    zoomFullSrcRef.current = url;
    setZoomFullSrc(url);
  }

  function handleReviewImageDoubleClick(e: ReactMouseEvent<HTMLImageElement>) {
    if (reviewZoom) {
      exitReviewZoom();
      return;
    }
    beginZoom(e.clientX, e.clientY);
  }

  function handleZoomImageLoaded(e: ReactSyntheticEvent<HTMLImageElement>) {
    const pending = pendingZoomAnchorRef.current;
    const container = reviewImageContainerRef.current;
    if (!pending || !container) return;
    pendingZoomAnchorRef.current = null;
    const img = e.currentTarget;
    const naturalW = img.naturalWidth;
    const naturalH = img.naturalHeight;
    const { rect, clickX, clickY, targetScale } = pending;
    if (!currentItem || !naturalW || !naturalH || rect.width === 0 || rect.height === 0) return;
    // fitScale = tỉ lệ trình duyệt đang thu nhỏ ảnh gốc để vừa khung (object-contain).
    // 1/fitScale đưa ảnh về đúng 100% — 1 pixel ảnh gốc = 1 pixel màn hình.
    const fitScale = Math.min(rect.width / naturalW, rect.height / naturalH);
    if (!fitScale) return;
    const maxScale = Math.max(REVIEW_MIN_SCALE, 1 / fitScale);
    const scale = Math.min(targetScale ?? maxScale, maxScale);
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const dx = clickX - centerX;
    const dy = clickY - centerY;
    // Dịch ảnh để đúng điểm vừa nhấp/cuộn đứng yên trên màn hình sau khi phóng to quanh tâm ảnh.
    setReviewZoom({ scale, maxScale, path: currentItem.file.relativePath, tx: dx * (1 - scale), ty: dy * (1 - scale) });
  }

  // Cuộn chuột/trackpad để zoom mượt dần, luôn giữ đúng điểm dưới con trỏ đứng yên — giống
  // Photoshop/Lightroom thay vì nhảy cấp tới thẳng 1 mức như double-click.
  const WHEEL_ZOOM_SENSITIVITY = 0.0018;

  function handleReviewWheel(e: ReactWheelEvent<HTMLDivElement>) {
    if (!currentItem) return;
    if (!zoomFullSrc) {
      if (e.deltaY >= 0) return; // đang ở fit, cuộn ra thì không có gì để làm
      e.preventDefault();
      // Chưa biết maxScale (cần load ảnh gốc trước) — bắt đầu ở mức zoom vừa phải, sẽ tự
      // kẹp lại theo maxScale thật trong handleZoomImageLoaded nếu ảnh có độ phân giải thấp.
      beginZoom(e.clientX, e.clientY, 1.8);
      return;
    }
    e.preventDefault();
    const container = reviewImageContainerRef.current;
    if (!container) return;
    setReviewZoom((prev) => {
      if (!prev) return prev;
      const factor = Math.exp(-e.deltaY * WHEEL_ZOOM_SENSITIVITY);
      const nextScale = Math.min(
        Math.max(prev.scale * factor, REVIEW_MIN_SCALE),
        prev.maxScale
      );
      if (nextScale === prev.scale) return prev;
      const rect = container.getBoundingClientRect();
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      // Điểm đang nằm dưới con trỏ, tính theo transform HIỆN TẠI (trước khi đổi scale).
      const localX = (e.clientX - centerX - prev.tx) / prev.scale;
      const localY = (e.clientY - centerY - prev.ty) / prev.scale;
      return {
        ...prev,
        scale: nextScale,
        tx: e.clientX - centerX - localX * nextScale,
        ty: e.clientY - centerY - localY * nextScale,
      };
    });
  }

  function handleZoomPointerDown(e: ReactPointerEvent<HTMLImageElement>) {
    if (!reviewZoom) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsZoomDragging(true);
    zoomDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originTx: reviewZoom.tx,
      originTy: reviewZoom.ty,
    };
  }

  function handleZoomPointerMove(e: ReactPointerEvent<HTMLImageElement>) {
    const drag = zoomDragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    setReviewZoom((prev) =>
      prev ? { ...prev, tx: drag.originTx + dx, ty: drag.originTy + dy } : prev
    );
  }

  function handleZoomPointerUp() {
    zoomDragRef.current = null;
    setIsZoomDragging(false);
  }

  // Filmstrip dưới màn hình review — tự cuộn ảnh đang xem vào giữa khung nhìn mỗi khi đổi.
  const activeThumbRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeThumbRef.current?.scrollIntoView({
      behavior: "smooth",
      inline: "center",
      block: "nearest",
    });
  }, [reviewIndex]);

  const [faceCropResult, setFaceCropResult] = useState<{
    item: CullingTestItem;
    urls: string[];
    signal: AbortSignal;
  } | null>(null);
  const faceCrops = faceCropResult?.item === currentItem && !faceCropResult.signal.aborted
    ? faceCropResult.urls
    : [];
  useEffect(() => {
    if (!currentItem || currentItem.metrics.faces.length <= 1) return;
    const controller = new AbortController();
    let urls: string[] = [];
    cropFacesFromFile(
      currentItem.file.file,
      currentItem.metrics.faces.map((face) => face.box),
      controller.signal
    ).then((result) => {
      if (controller.signal.aborted) {
        result.filter(Boolean).forEach((url) => URL.revokeObjectURL(url));
        return;
      }
      urls = result;
      if (urls.some(Boolean)) setFaceCropResult({ item: currentItem, urls, signal: controller.signal });
    }).catch(() => {
      // Nếu ảnh gốc không giải mã được, vẫn hiển thị bản preview.
    });
    return () => {
      controller.abort();
      urls.filter(Boolean).forEach((url) => URL.revokeObjectURL(url));
    };
  }, [currentItem]);

  const reviewDialogRef = useRef<HTMLDivElement>(null);
  const reviewCloseRef = useRef<HTMLButtonElement>(null);
  const reviewOpen = Boolean(currentItem);
  useFocusTrap(reviewDialogRef, reviewOpen);
  useEffect(() => {
    if (!reviewOpen) return;
    const previous = document.activeElement;
    reviewCloseRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [reviewOpen]);

  useEffect(() => {
    if (currentItem) {
      const prev = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = prev;
      };
    }
  }, [currentItem]);

  const itemByPath = useMemo(
    () => new Map(items.map((item) => [item.file.relativePath, item])),
    [items]
  );

  // Sprint 2 — dữ liệu cho So sánh/Survey (cập nhật theo quyết định/sao/nhãn mới nhất).
  const compareEntries = useMemo<CompareEntry[]>(() => {
    if (!compareView) return [];
    return compareView.poolPaths.flatMap((path) => {
      const item = itemByPath.get(path);
      if (!item) return [];
      const analysis = analysisByPath.get(path);
      return [
        {
          path,
          name: item.file.file.name,
          previewSrc: previews[path],
          file: item.file.file,
          canZoomOriginal: !isRawFileName(item.file.file.name),
          decision: decisions[path] ?? "yellow",
          rating: ratings[path] ?? 0,
          label: labels[path] ?? null,
          aiScore: analysis ? Math.round(analysis.overall_score * 100) : null,
          isBestPick: (analysis?.is_best_pick ?? false) && (sceneAndBurstByPath.get(path)?.burst?.items.length ?? 0) > 1,
          rejectReasons: analysis?.reject_reasons.map((reason) => REJECT_REASON_LABEL[reason]) ?? [],
        },
      ];
    });
  }, [compareView, itemByPath, analysisByPath, previews, decisions, ratings, labels, sceneAndBurstByPath]);

  // --- Sprint 2: xuất XMP / TXT / CSV ---
  function exportFileBase(): string {
    const name = (album?.name ?? scanResult?.folderName ?? "lensproof").replace(/[\\/:*?"<>|]+/g, "_");
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    return `${name}_cull_${stamp}`;
  }

  function matchesExportScope(path: string): boolean {
    const decision = decisions[path] ?? "yellow";
    switch (exportScope) {
      case "keep":
        return decision === "green";
      case "keep_review":
        return decision !== "red";
      case "rated":
        return (ratings[path] ?? 0) > 0;
      case "labeled":
        return Boolean(labels[path]);
      case "all":
        return true;
    }
  }

  /** Ảnh theo thứ tự chụp (buổi -> cụm -> ảnh), như thứ tự upload. */
  const chronologicalItems = useMemo(
    () => scenes.flatMap((scene) => scene.bursts.flatMap((burst) => burst.items)),
    [scenes]
  );

  function handleExportTxt() {
    const names = chronologicalItems
      .filter((item) => matchesExportScope(item.file.relativePath))
      .map((item) => item.file.file.name);
    downloadTextFile(`${exportFileBase()}.txt`, buildFileListTxt(names, exportStripExtension));
  }

  function handleExportCsv() {
    const rows: CullExportRow[] = chronologicalItems.map((item) => {
      const path = item.file.relativePath;
      const analysis = analysisByPath.get(path);
      const context = sceneAndBurstByPath.get(path);
      const { camera } = item.sceneSignals;
      return {
        fileName: item.file.file.name,
        relativePath: path,
        rawFileName: importItemByPath.get(path)?.raw?.file.name ?? null,
        decision: decisions[path] ?? "yellow",
        aiFlag: aiFlagRef.current.get(path) ?? classifyCullingFlag(item.metrics, analysis, scoringConfig),
        rating: ratings[path] ?? 0,
        label: labels[path] ?? null,
        score: item.error || !analysis ? null : Math.round(analysis.overall_score * 100),
        rejectReasons: analysis?.reject_reasons.map((reason) => REJECT_REASON_LABEL[reason]) ?? [],
        eyeStatus: EYE_LABEL[item.metrics.eyeStatus],
        faceCount: item.metrics.faceCount,
        sharpness: item.metrics.sharpnessScore,
        sceneNumber: context ? context.sceneIndex + 1 : null,
        burstNumber: context?.burst ? context.burst.burstId + 1 : null,
        burstSize: context?.burst?.items.length ?? 1,
        isBestPick: Boolean(context?.burst && analysis?.is_best_pick),
        capturedAt: new Date(itemTimestampMs(item)).toISOString(),
        camera: [camera.cameraMake, camera.cameraModel].filter(Boolean).join(" "),
        preset: preset.label,
        error: item.error ?? null,
      };
    });
    downloadCsv(`${exportFileBase()}.csv`, buildCullCsv(rows));
  }

  /** Sidecar sẽ ghi: chỉ ảnh có sao/nhãn (hoặc bị loại khi bật ghi Reject) — không tạo .xmp
   * rỗng cho mọi ảnh, không đè rating Lightroom của ảnh LensProof không có ý kiến. */
  const xmpTargets = useMemo(() => {
    return items.flatMap((item) => {
      const path = item.file.relativePath;
      if (movedPaths.has(path)) return [];
      const fields = {
        rating: xmpRatingFor(decisions[path] ?? "yellow", ratings[path] ?? 0, xmpMarkRejected),
        label: labels[path] ?? null,
      };
      if (!hasXmpContent(fields)) return [];
      const importItem = importItemByPath.get(path);
      // Cặp RAW+JPG: sidecar theo tên RAW (Lightroom chỉ đọc .xmp của RAW).
      const imageFile = importItem?.raw ?? importItem?.jpg ?? item.file;
      return [{ dir: imageFile.parentDirHandle, imageFileName: imageFile.file.name, fields }];
    });
  }, [items, movedPaths, decisions, ratings, labels, xmpMarkRejected, importItemByPath]);

  function renderPresetPicker(compact = false) {
    if (compact) {
      return (
        <label className="flex items-center gap-2 font-mono text-xs tracking-wider text-zinc-400">
          Preset
          <select
            value={presetId}
            onChange={(e) => setPresetId(e.target.value as CullingPresetId)}
            title={preset.description}
            className="rounded-full border border-white/10 bg-zinc-900 px-2 py-1 text-zinc-100"
          >
            {CULLING_PRESETS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      );
    }
    return (
      <div className="rounded-lg border border-white/10 bg-zinc-900 p-3">
        <p className="text-sm font-medium text-zinc-100">Thể loại chụp</p>
        <p className="text-xs text-zinc-500">
          Chỉnh cách AI chấm điểm và chọn chủ thể ưu tiên. Đổi lại được bất cứ lúc nào — ảnh bạn chưa tự
          đổi màu sẽ được chấm lại.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {CULLING_PRESETS.map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => setPresetId(option.id)}
              className={`rounded-full border px-3 py-1 text-xs ${
                presetId === option.id
                  ? "border-white bg-white text-zinc-950"
                  : "border-white/10 text-zinc-300 hover:bg-zinc-800"
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs text-zinc-400">{preset.description}</p>
      </div>
    );
  }

  async function handleWriteXmp() {
    if (!scanResult || xmpTargets.length === 0) return;
    const confirmed = window.confirm(
      `Ghi ${xmpTargets.length} file .xmp (rating/nhãn màu) cạnh ảnh gốc trong thư mục "${scanResult.folderName}"?\n\n` +
        `File ảnh không bị sửa. File .xmp có sẵn (Lightroom/máy ảnh tạo) chỉ được cập nhật Rating/Label, giữ nguyên mọi dữ liệu khác.`
    );
    if (!confirmed) return;
    const targets = xmpTargets;
    setLocalAction({ kind: "running", action: "xmp", done: 0, total: targets.length });
    try {
      if (!(await ensureReadWritePermission(scanResult.rootHandle))) {
        throw new Error("Trình duyệt không cấp quyền ghi trên thư mục đã chọn.");
      }
      const result = await writeXmpSidecars(targets, (done, total) =>
        setLocalAction({ kind: "running", action: "xmp", done, total })
      );
      setLocalAction({
        kind: "done",
        action: "xmp",
        message:
          `Đã ghi XMP: ${result.created} file mới, cập nhật ${result.merged} file có sẵn.` +
          (result.skipped.length > 0
            ? ` Bỏ qua ${result.skipped.length} file .xmp không đọc được (giữ nguyên): ${result.skipped.slice(0, 3).join(", ")}${result.skipped.length > 3 ? "…" : ""}.`
            : "") +
          " Trong Lightroom: chọn ảnh → Metadata → Read Metadata from Files.",
      });
    } catch (err) {
      setLocalAction({
        kind: "error",
        action: "xmp",
        message: err instanceof Error ? err.message : "Ghi XMP thất bại",
      });
    }
  }

  if (!supported) {
    return (
      <div className="max-w-2xl">
        <div className="rounded-md border border-amber-500/30 bg-amber-950/60 px-3 py-2 text-sm text-amber-300">
          {FILE_SYSTEM_ACCESS_UNSUPPORTED_MESSAGE}
        </div>
        <Link
          to={`/admin/albums/${albumId}`}
          className="mt-3 inline-block text-sm text-zinc-400 hover:text-zinc-100"
        >
          ← Quay lại album
        </Link>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl">
      <div className="flex items-end justify-between border-b border-white/10 pb-[25px]">
        <div>
          <h1 className="text-2xl font-bold tracking-tight sm:text-3xl text-zinc-100">
            Chế độ phân cảnh
          </h1>
          <p className="mt-1 text-base text-zinc-400">
            {album ? `${album.name} — ` : ""}Duyệt và gộp ảnh theo thời gian thực.
          </p>
        </div>
        <Link
          to={`/admin/albums/${albumId}`}
          className="text-sm text-zinc-400 hover:text-zinc-100"
        >
          ← Quay lại album
        </Link>
      </div>

      {sessionSaveError && (
        <p role="alert" className="mt-3 text-sm text-amber-300">
          Không truy cập được phiên culling trên trình duyệt. Các chỉnh sửa mới có thể mất khi tải lại.
        </p>
      )}
      {analysisSaveError && (
        <p role="status" className="mt-3 text-sm text-amber-300">
          Một số kết quả phân tích không lưu được và có thể phải phân tích lại khi mở phiên.
        </p>
      )}

      {!scanResult && (
        <div className="mt-6">
          <button
            type="button"
            onClick={handlePickFolder}
            disabled={isScanning}
            className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-400 disabled:opacity-50"
          >
            {isScanning ? "Đang quét…" : "Chọn thư mục ảnh gốc trên máy"}
          </button>
          {scanError && (
            <p className="mt-2 rounded-md bg-red-950/50 px-3 py-2 text-sm text-red-300">
              {scanError}
            </p>
          )}
          {savedSessions.length > 0 && (
            <div className="mt-6 rounded-lg border border-white/10 bg-zinc-900 p-4">
              <h3 className="text-sm font-semibold text-zinc-100">Phiên culling đã lưu trên máy này</h3>
              <p className="mt-1 text-xs text-zinc-400">
                Quyết định, sao, nhãn màu và ảnh đã phân tích được tự lưu trên trình duyệt này.
              </p>
              <ul className="mt-3 divide-y divide-white/5">
                {savedSessions.map((session) => (
                  <li key={session.key} className="flex flex-wrap items-center justify-between gap-3 py-2 text-sm">
                    <span className="min-w-0">
                      <span className="font-medium text-zinc-100">"{session.folderName}"</span>
                      <span className="block font-mono text-[11px] text-zinc-500">
                        {Object.keys(session.photos).length} ảnh · {countTouchedPhotos(session)} ảnh đã chỉnh ·{" "}
                        {getCullingPreset(session.presetId).label} · lưu{" "}
                        {new Date(session.savedAt).toLocaleString("vi-VN")}
                      </span>
                    </span>
                    <span className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleReopenSession(session)}
                        disabled={isScanning}
                        className="rounded-lg border border-white/10 px-3 py-1 text-xs font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
                      >
                        Mở lại thư mục
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteSession(session)}
                        className="text-xs text-zinc-500 hover:text-rose-300"
                      >
                        Xoá
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {scanResult && (
        <div aria-live="polite">
          {quarantineCount > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-3 rounded-md border border-white/10 bg-zinc-950 px-3 py-2 text-xs text-zinc-300">
              <span>
                {quarantineCount} file đang nằm trong thư mục "{QUARANTINE_FOLDER_NAME}"
              </span>
              <button
                type="button"
                onClick={handleRestoreQuarantine}
                disabled={localAction.kind === "running" || isRunning}
                className="rounded-lg border border-white/10 px-2 py-1 text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
              >
                Khôi phục tất cả về chỗ cũ
              </button>
              <button
                type="button"
                onClick={handleEmptyQuarantine}
                disabled={localAction.kind === "running"}
                className="rounded-lg border border-rose-500/30 px-2 py-1 text-rose-300 hover:bg-red-950/50 disabled:opacity-50"
              >
                Xoá hẳn (không hoàn tác)
              </button>
            </div>
          )}

          {localAction.kind === "running" && (
            <p className="mt-3 text-sm text-zinc-400">
              {LOCAL_ACTION_RUNNING_LABEL[localAction.action]}{" "}
              {localAction.done}/{localAction.total} file...
            </p>
          )}
          {localAction.kind === "done" && (
            <p className="mt-3 rounded-md bg-emerald-950/60 px-3 py-2 text-sm text-emerald-300">
              {localAction.message}
            </p>
          )}
          {localAction.kind === "error" && (
            <p className="mt-3 rounded-md bg-red-950/50 px-3 py-2 text-sm text-red-300">
              {localAction.message}
            </p>
          )}
        </div>
      )}

      {scanResult && items.length === 0 && !isRunning && (
        <div className="mt-6 max-w-3xl space-y-3">
          {matchedSession && (
            <div className="rounded-lg border border-indigo-500/30 bg-indigo-950/40 px-4 py-3 text-sm text-indigo-100">
              <p>
                Có phiên culling đã lưu cho thư mục này ({countTouchedPhotos(matchedSession)} ảnh đã chỉnh, lưu{" "}
                {new Date(matchedSession.savedAt).toLocaleString("vi-VN")}).
              </p>
              <label className="mt-2 flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={restoreMatched}
                  onChange={(e) => setRestoreMatched(e.target.checked)}
                />
                Khôi phục quyết định, sao, nhãn màu, preset và độ lệch giờ máy ảnh
              </label>
              {!restoreMatched && (
                <p className="mt-1 text-xs text-amber-300">
                  Bắt đầu mới sẽ thay thế các lượt chọn đã lưu của phiên này.
                </p>
              )}
            </div>
          )}
          {!(matchedSession && restoreMatched) && renderPresetPicker()}
          <div className="flex items-center gap-3">
          <span className="text-sm text-zinc-400">
            "{scanResult.folderName}": {importSummary?.total ?? 0} ảnh
            {importSummary && (
              <span className="block text-xs text-zinc-500">
                {importSummary.pairs} cặp RAW+JPG · {importSummary.jpgOnly} chỉ JPG ·{" "}
                {importSummary.rawOnly} chỉ RAW —{" "}
                {Object.entries(importSummary.byExtension)
                  .sort((a, b) => b[1] - a[1])
                  .map(([ext, n]) => `${formatLabel(ext)} ${n}`)
                  .join(", ")}
              </span>
            )}
          </span>
          <button
            type="button"
            onClick={() => void handleAnalyze()}
            className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-400"
          >
            {matchedSession && restoreMatched ? "Tiếp tục phiên culling" : "Bắt đầu phân tích"}
          </button>
          <button
            type="button"
            onClick={handlePickFolder}
            className="text-sm text-zinc-400 hover:text-zinc-100"
          >
            Chọn thư mục khác
          </button>
          </div>
        </div>
      )}

      {runError && (
        <p className="mt-2 rounded-md bg-red-950/50 px-3 py-2 text-sm text-red-300">
          {runError}
        </p>
      )}

      {!isRunning && items.length > 0 && remainingCount > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-zinc-300">
          <span>Còn {remainingCount} ảnh chưa phân tích.</span>
          <button
            type="button"
            disabled={preparingUpload || localAction.kind === "running"}
            onClick={() => void handleAnalyze(true)}
            className="rounded-lg bg-indigo-500 px-3 py-1.5 font-medium text-white disabled:opacity-50"
          >
            Tiếp tục phân tích
          </button>
        </div>
      )}

      {isRunning && (
        <div className="mt-4 rounded-lg border border-white/10 bg-zinc-900 p-3 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-zinc-100">
              {progress
                ? `Đang phân tích ${progress.processed}/${progress.total} · ${progress.currentFileName}`
                : "Đang chuẩn bị phân tích…"}
            </span>
            <div className="flex items-center gap-3">
              {progress && (
                <span className="font-mono text-xs tracking-wider text-zinc-400">
                  {progress.imagesPerSecond.toFixed(2)} ảnh/giây
                </span>
              )}
              <button
                type="button"
                onClick={handleStopAnalyze}
                className="rounded-lg border border-rose-500/30 px-2 py-1 text-xs font-medium text-rose-300 hover:bg-red-950/50"
              >
                Dừng
              </button>
            </div>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
            <div
              className="h-full rounded-full bg-indigo-500 transition"
              style={{
                width: `${progress ? (progress.processed / progress.total) * 100 : 0}%`,
              }}
            />
          </div>
        </div>
      )}

      {items.length > 0 && (
        <div className="mt-4 rounded-lg border border-white/10 bg-zinc-950 p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                onClick={() => setViewMode("flat")}
                className={`rounded-full border px-3 py-1 font-mono tracking-wider ${
                  viewMode === "flat"
                    ? "border-white bg-white text-zinc-950"
                    : "border-white/10 text-zinc-400 hover:bg-zinc-800"
                }`}
              >
                Lưới phẳng
              </button>
              <button
                type="button"
                onClick={() => setViewMode("scenes")}
                className={`rounded-full border px-3 py-1 font-mono tracking-wider ${
                  viewMode === "scenes"
                    ? "border-white bg-white text-zinc-950"
                    : "border-white/10 text-zinc-400 hover:bg-zinc-800"
                }`}
              >
                Theo buổi chụp ({scenes.length})
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {(
                [
                  { value: "all", label: "Tất cả", count: counts.total, dot: null },
                  { value: "green", label: "Giữ", count: counts.keep, dot: "bg-emerald-400" },
                  { value: "yellow", label: "Xem lại", count: counts.review, dot: "bg-amber-400" },
                  { value: "red", label: "Loại", count: counts.reject, dot: "bg-red-500" },
                ] as const
              ).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => selectDecisionFilter(option.value)}
                  className={`flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono tracking-wider ${
                    decisionFilter === option.value
                      ? "border-white bg-white text-zinc-950"
                      : "border-white/10 text-zinc-400 hover:bg-zinc-800"
                  }`}
                >
                  {option.dot && <span className={`h-2 w-2 rounded-full ${option.dot}`} />}
                  {option.label} {option.count}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-white/5 pt-3 text-xs">
            <div className="flex flex-wrap items-center gap-3">
              {renderPresetPicker(true)}
              <span className="hidden text-zinc-500 lg:inline">{preset.description}</span>
            </div>
            <div className="flex items-center gap-2 font-mono tracking-wider">
              <button
                type="button"
                onClick={handleUndo}
                disabled={history.past.length === 0}
                title={`Hoàn tác${history.past.length ? `: ${describeStep(history.past[history.past.length - 1])}` : ""} (⌘/Ctrl+Z)`}
                className="rounded-full border border-white/10 px-3 py-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
              >
                ↶ Hoàn tác
              </button>
              <button
                type="button"
                onClick={handleRedo}
                disabled={history.future.length === 0}
                title={`Làm lại${history.future.length ? `: ${describeStep(history.future[history.future.length - 1])}` : ""} (⌘/Ctrl+Shift+Z)`}
                className="rounded-full border border-white/10 px-3 py-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-40"
              >
                ↷ Làm lại
              </button>
              {sessionSavedAt && (
                <span className="text-zinc-500" title="Phiên được tự lưu trên máy này (IndexedDB)">
                  Đã lưu {new Date(sessionSavedAt).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                </span>
              )}
            </div>
          </div>

          {resumePath && pathToIndex.has(resumePath) && !isRunning && (
            <div className="mt-3 flex items-center justify-between rounded-md border border-indigo-500/30 bg-indigo-950/40 px-3 py-2 text-xs text-indigo-100">
              <span>Đã khôi phục phiên. Tiếp tục từ ảnh đang xem dở?</span>
              <span className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    selectReviewIndex(pathToIndex.get(resumePath)!);
                    setResumePath(null);
                  }}
                  className="rounded-lg bg-indigo-500 px-3 py-1 font-medium text-white hover:bg-indigo-400"
                >
                  Mở {resumePath.split("/").pop()}
                </button>
                <button type="button" onClick={() => setResumePath(null)} className="text-indigo-300 hover:text-white">
                  Bỏ qua
                </button>
              </span>
            </div>
          )}

          {selectedPaths.size > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-indigo-500/30 bg-indigo-950/40 px-3 py-2 text-xs text-indigo-100">
              <span className="font-mono tracking-wider">Đã chọn {selectedPaths.size} ảnh</span>
              <button
                type="button"
                disabled={selectedItems.length < 2}
                onClick={() =>
                  openCompareView(
                    "compare",
                    selectedItems,
                    selectedItems.slice(0, 2).map((item) => item.file.relativePath)
                  )
                }
                className="rounded-lg bg-indigo-500 px-3 py-1 font-medium text-white hover:bg-indigo-400 disabled:opacity-40"
              >
                So sánh
              </button>
              <button
                type="button"
                disabled={selectedItems.length < 2}
                onClick={() =>
                  openCompareView(
                    "survey",
                    selectedItems,
                    selectedItems.slice(0, SURVEY_MAX).map((item) => item.file.relativePath)
                  )
                }
                className="rounded-lg border border-indigo-400/40 px-3 py-1 font-medium hover:bg-indigo-900/60 disabled:opacity-40"
              >
                Survey{selectedItems.length > SURVEY_MAX ? ` (${SURVEY_MAX} ảnh đầu)` : ""}
              </button>
              <span className="mx-1 h-4 w-px bg-white/10" />
              {(["green", "yellow", "red"] as const).map((decision) => (
                <button
                  key={decision}
                  type="button"
                  onClick={() => setDecisionFor([...selectedPaths], decision)}
                  className="flex items-center gap-1 rounded-lg border border-white/10 px-2 py-1 hover:bg-zinc-800"
                >
                  <span className={`h-2 w-2 rounded-full ${DECISION_DOT[decision]}`} />
                  {DECISION_LABEL[decision]}
                </button>
              ))}
              <RatingStars value={0} onChange={(rating) => setRatingFor([...selectedPaths], rating)} />
              <button
                type="button"
                onClick={() => setSelectedPaths(new Set())}
                className="ml-auto text-indigo-300 hover:text-white"
              >
                Bỏ chọn
              </button>
            </div>
          )}

          {decisionFilter !== "all" && (
            <p className="mt-2 font-mono text-[11px] tracking-wider text-zinc-500">
              Đang hiện {displayOrderItems.length} ảnh. Ảnh đổi màu khi đang lọc vẫn hiện tới khi
              chọn lại bộ lọc.
            </p>
          )}

          <div
            ref={setGridContainerNode}
            className="relative mt-3"
            style={{ height: rowVirtualizer.getTotalSize() }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const row = gridRows[virtualRow.index];
              if (!row) return null;
              return (
                <div
                  key={row.key}
                  ref={rowVirtualizer.measureElement}
                  data-index={virtualRow.index}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  {row.kind === "sceneHeader" && (
                    <div className="flex items-center gap-4 pb-2 pt-4 first:pt-0">
                      <h3 className="text-xl font-semibold text-zinc-100">
                        Buổi {row.scene.sceneId + 1} —{" "}
                        {formatTimeRange(row.scene.startMs, row.scene.endMs)}
                      </h3>
                      <span className="border border-white/10 bg-zinc-900 px-[9px] py-[5px] font-mono text-xs tracking-wider text-zinc-400">
                        {row.scene.items.length} ảnh
                      </span>
                    </div>
                  )}
                  {row.kind === "cards" && (
                    <div className="flex gap-4 pb-4">
                      {row.cards.map((card) => renderGridCard(card))}
                    </div>
                  )}
                  {row.kind === "burstExpanded" && (
                    <div className="mb-4 rounded-lg border border-white/10 bg-zinc-900 p-3">
                      <div className="flex flex-wrap gap-4">
                        {row.burst.items.map((it) => (
                          <div
                            key={it.file.relativePath}
                            className="shrink-0"
                            style={{ width: itemSize || undefined }}
                          >
                            {renderPhotoCard(it, {
                              isRepresentative: it === row.burst.representative,
                            })}
                          </div>
                        ))}
                      </div>
                      <div className="mt-2 flex items-center gap-3 text-xs">
                        <button
                          type="button"
                          onClick={() => toggleBurst(row.burst.burstId)}
                          className="font-mono tracking-wider text-zinc-400 hover:text-zinc-100"
                        >
                          Thu gọn loạt này
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            openCompareView(
                              "compare",
                              row.burst.items,
                              [
                                row.burst.representative.file.relativePath,
                                (row.burst.items.find((it) => it !== row.burst.representative) ?? row.burst.items[1])
                                  .file.relativePath,
                              ]
                            )
                          }
                          className="font-mono tracking-wider text-indigo-300 hover:text-indigo-200"
                        >
                          So sánh trong cụm
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            openCompareView(
                              "survey",
                              row.burst.items,
                              row.burst.items.slice(0, SURVEY_MAX).map((it) => it.file.relativePath)
                            )
                          }
                          className="font-mono tracking-wider text-indigo-300 hover:text-indigo-200"
                        >
                          Survey cụm
                        </button>
                        <button
                          type="button"
                          onClick={() => rejectRestOfBurst(row.burst)}
                          className="font-mono tracking-wider text-rose-300 hover:text-red-300"
                        >
                          Loại {row.burst.items.length - 1} ảnh còn lại (giữ
                          đại diện ★)
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {cameras.length >= 2 && (
            <div className="mt-6">
              <CameraSyncPanel
                cameras={cameras}
                offsets={cameraOffsets}
                onChange={(key, seconds) => setCameraOffsets((prev) => ({ ...prev, [key]: seconds }))}
                description="Ảnh từ nhiều máy được sắp và gom buổi chụp theo giờ đã đồng bộ. Nhập độ lệch cho máy chạy sai giờ (âm = máy chạy nhanh), định dạng phút:giây hoặc giờ:phút:giây. Độ lệch được lưu kèm ảnh khi upload — chỉnh lại sau ở trang album vẫn được."
              />
            </div>
          )}

          <div className="mt-6 rounded-lg border border-white/10 bg-zinc-900 p-4">
            <h3 className="text-sm font-semibold text-zinc-100">Xuất kết quả culling</h3>
            <p className="mt-1 text-xs text-zinc-400">
              Mang sao, nhãn màu và quyết định sang Lightroom, Capture One, Photo Mechanic hoặc bảng tính.
            </p>
            <div className="mt-3 grid gap-3 md:grid-cols-3">
              <div className="rounded-md border border-white/10 bg-zinc-950 p-3 text-xs">
                <p className="font-semibold text-zinc-100">XMP sidecar</p>
                <p className="mt-1 text-zinc-400">
                  Ghi file .xmp cạnh ảnh gốc (theo tên RAW nếu có). Chỉ ghi ảnh có sao/nhãn
                  {xmpMarkRejected ? " hoặc bị Loại" : ""} — {xmpTargets.length} ảnh.
                </p>
                <label className="mt-2 flex items-center gap-2 text-zinc-300">
                  <input
                    type="checkbox"
                    checked={xmpMarkRejected}
                    onChange={(e) => setXmpMarkRejected(e.target.checked)}
                  />
                  Ảnh Loại ghi Rating = -1 (Reject)
                </label>
                <button
                  type="button"
                  onClick={handleWriteXmp}
                  disabled={xmpTargets.length === 0 || localAction.kind === "running"}
                  className="mt-2 rounded-lg border border-white/10 px-3 py-1.5 font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
                >
                  Ghi {xmpTargets.length} file XMP
                </button>
              </div>
              <div className="rounded-md border border-white/10 bg-zinc-950 p-3 text-xs">
                <p className="font-semibold text-zinc-100">Danh sách TXT</p>
                <p className="mt-1 text-zinc-400">Mỗi dòng 1 tên file — dán vào ô lọc của Lightroom/Capture One.</p>
                <select
                  value={exportScope}
                  onChange={(e) => setExportScope(e.target.value as ExportScope)}
                  className="mt-2 w-full rounded border border-white/10 bg-zinc-900 px-2 py-1 text-zinc-100"
                >
                  {(Object.keys(EXPORT_SCOPE_LABEL) as ExportScope[]).map((scope) => (
                    <option key={scope} value={scope}>
                      {EXPORT_SCOPE_LABEL[scope]}
                    </option>
                  ))}
                </select>
                <label className="mt-2 flex items-center gap-2 text-zinc-300">
                  <input
                    type="checkbox"
                    checked={exportStripExtension}
                    onChange={(e) => setExportStripExtension(e.target.checked)}
                  />
                  Bỏ đuôi file (khớp cả RAW lẫn JPG)
                </label>
                <button
                  type="button"
                  onClick={handleExportTxt}
                  className="mt-2 rounded-lg border border-white/10 px-3 py-1.5 font-medium text-zinc-100 hover:bg-zinc-800"
                >
                  Tải TXT
                </button>
              </div>
              <div className="rounded-md border border-white/10 bg-zinc-950 p-3 text-xs">
                <p className="font-semibold text-zinc-100">Báo cáo CSV</p>
                <p className="mt-1 text-zinc-400">
                  Toàn bộ {counts.total} ảnh: quyết định, gợi ý AI, điểm, lý do loại, sao, nhãn, buổi/cụm, giờ
                  chụp, máy ảnh. Mở được bằng Excel/Google Sheets.
                </p>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="mt-2 rounded-lg border border-white/10 px-3 py-1.5 font-medium text-zinc-100 hover:bg-zinc-800"
                >
                  Tải CSV
                </button>
              </div>
            </div>
          </div>

          <div className="mt-6 rounded-lg border border-white/10 bg-zinc-900 p-4">
            <h3 className="text-sm font-semibold text-zinc-100">
              Hành động cuối trên file gốc trên máy (tuỳ chọn)
            </h3>
            <p className="mt-1 text-xs text-zinc-400">
              Áp dụng cho cả cặp RAW+JPG theo quyết định giữ/loại ở trên. Nội
              dung file gốc không bao giờ bị sửa: sao chép không ghi đè file có
              sẵn, ảnh loại được chuyển vào thư mục "{QUARANTINE_FOLDER_NAME}"
              (khôi phục được) chứ không bị xoá. Có thể bỏ qua và bấm thẳng
              "Tiếp tục upload" bên dưới.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={handleCopyKept}
                disabled={
                  keptPairs.length === 0 || preparingUpload || localAction.kind === "running"
                }
                className="rounded-lg border border-white/10 px-3 py-1.5 text-sm font-medium text-zinc-100 hover:bg-zinc-800 disabled:opacity-50"
              >
                Sao chép {keptPairs.length} ảnh "giữ" sang thư mục khác
              </button>
              <button
                type="button"
                onClick={handleQuarantineRejected}
                disabled={
                  rejectedPairs.length === 0 || preparingUpload || localAction.kind === "running"
                }
                className="rounded-lg border border-amber-500/30 px-3 py-1.5 text-sm font-medium text-amber-200 hover:bg-amber-950/40 disabled:opacity-50"
              >
                Chuyển {rejectedPairs.length} ảnh "loại" vào thư mục riêng
              </button>
            </div>

          </div>

          {handoffError && (
            <p role="alert" className="mt-3 rounded-md bg-red-950/50 px-3 py-2 text-sm text-red-300">
              {handoffError}
            </p>
          )}
          <div className="sticky bottom-0 mt-6 flex items-center justify-between rounded-lg border border-white/10 bg-zinc-950/95 px-4 py-3 text-sm shadow-md backdrop-blur">
            <span className="font-mono tracking-wider text-zinc-400">
              {counts.total} ảnh · Giữ {counts.keep} · Xem lại {counts.review} ·
              Loại {counts.reject}
            </span>
            <button
              type="button"
              onClick={handleContinueToUpload}
              disabled={isRunning || preparingUpload || localAction.kind === "running" || counts.keep === 0}
              className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-400 disabled:opacity-50"
            >
              {preparingUpload ? "Đang chuẩn bị upload…" : `Tiếp tục upload ${counts.keep} ảnh đã giữ`}
            </button>
          </div>
        </div>
      )}

      {currentItem &&
        createPortal(
          <div ref={reviewDialogRef} role="dialog" aria-modal="true" aria-label="Duyệt ảnh" className="fixed inset-0 z-[100] flex flex-col bg-[#090a0f] text-slate-100 overflow-hidden">
            {/* Top Header */}
            <div className="flex h-14 shrink-0 items-center justify-between border-b border-white/10 bg-zinc-950/90 px-6 backdrop-blur-md">
              <div className="flex items-center gap-3">
                <button
                  ref={reviewCloseRef}
                  type="button"
                  aria-label="Quay lại lưới"
                  onClick={() => selectReviewIndex(null)}
                  className="flex items-center justify-center rounded-xl p-2 text-zinc-400 hover:bg-white/10 hover:text-white transition-colors"
                  title="Quay lại lưới (Esc)"
                >
                  <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <line x1="19" y1="12" x2="5" y2="12" />
                    <polyline points="12 19 5 12 12 5" />
                  </svg>
                </button>
                {album && (
                  <span className="text-sm font-bold text-white">
                    {album.name}
                  </span>
                )}
                {currentContext && (
                  <span className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 font-mono text-[11px] text-zinc-300">
                    Cảnh {currentContext.sceneIndex + 1}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-4">
                <span className="text-xs text-zinc-400 font-mono">
                  {reviewIndex! + 1} / {displayOrderItems.length} ảnh
                  {isRunning && " (đang phân tích...)"}
                  {currentContext?.burst && (
                    <span className="text-amber-400">
                      {" "}
                      • Cụm {currentContext.burst.burstId + 1} ({currentContext.burst.items.length} ảnh)
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => openCompareFromReview("compare")}
                  className="rounded-full border border-white/10 bg-white/5 px-3 py-1 font-mono text-[11px] tracking-wider text-zinc-300 hover:text-white"
                  title="So sánh ảnh này với ảnh kế tiếp (C)"
                >
                  So sánh (C)
                </button>
                <button
                  type="button"
                  onClick={() => openCompareFromReview("survey")}
                  className="rounded-full border border-white/10 bg-white/5 px-3 py-1 font-mono text-[11px] tracking-wider text-zinc-300 hover:text-white"
                  title="Xem cả cụm burst cùng lúc (N)"
                >
                  Survey (N)
                </button>
                <button
                  type="button"
                  onClick={() => setAutoSkipFlagged((prev) => !prev)}
                  className={`rounded-full border px-3 py-1 font-mono text-[11px] tracking-wider transition-colors ${
                    autoSkipFlagged
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                      : "border-white/10 bg-white/5 text-zinc-400 hover:text-white"
                  }`}
                >
                  Tự động bỏ qua ảnh loại (S): {autoSkipFlagged ? "Bật" : "Tắt"}
                </button>
              </div>
            </div>

            {/* Middle Main Content Area: Large Preview Center + Close-up Panel Right */}
            <div className="relative flex flex-1 min-h-0 overflow-hidden">
              {/* Photo Viewport Container */}
              <div
                ref={reviewImageContainerRef}
                onWheel={handleReviewWheel}
                className="relative flex flex-1 min-h-0 min-w-0 items-center justify-center overflow-hidden p-4 select-none"
              >
                {readyPreviewSrc && (
                  <img
                    key={readyPreviewSrc}
                    src={readyPreviewSrc}
                    alt={currentItem.file.file.name}
                    onDoubleClick={handleReviewImageDoubleClick}
                    width={1600}
                    height={1067}
                    className={`h-auto max-h-full w-auto max-w-full cursor-zoom-in rounded-xl border border-white/10 object-contain shadow-2xl [animation:fade-in_180ms_ease-out] ${
                      reviewZoom ? "invisible" : ""
                    }`}
                  />
                )}
                {zoomFullSrc && (
                  <img
                    src={zoomFullSrc}
                    alt={currentItem.file.file.name}
                    draggable={false}
                    onLoad={handleZoomImageLoaded}
                    onDoubleClick={handleReviewImageDoubleClick}
                    onPointerDown={handleZoomPointerDown}
                    onPointerMove={handleZoomPointerMove}
                    onPointerUp={handleZoomPointerUp}
                    onPointerLeave={handleZoomPointerUp}
                    style={
                      reviewZoom
                        ? {
                            transform: `translate(${reviewZoom.tx}px, ${reviewZoom.ty}px) scale(${reviewZoom.scale})`,
                            transformOrigin: "center center",
                            transition: isZoomDragging
                              ? "none"
                              : "transform 150ms cubic-bezier(0.22, 1, 0.36, 1)",
                          }
                        : undefined
                    }
                    className={`absolute inset-0 h-full w-full object-contain ${
                      reviewZoom ? "cursor-grab active:cursor-grabbing" : "invisible"
                    }`}
                  />
                )}
                {reviewZoom && (
                  <span className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full border border-white/20 bg-black/80 px-3 py-1 text-xs font-mono font-medium text-white backdrop-blur-md">
                    Zoom {Math.round((reviewZoom.scale / reviewZoom.maxScale) * 100)}% — cuộn để zoom, kéo để di chuyển, nhấp đúp/Esc để thoát
                  </span>
                )}

                {/* Left/Right arrow buttons */}
                <button
                  type="button"
                  onClick={() => moveTo(reviewIndex! - 1, -1)}
                  disabled={reviewIndex === 0}
                  className="absolute left-4 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-2xl border border-white/10 bg-zinc-900/70 text-white shadow-xl backdrop-blur-md transition hover:bg-zinc-800 disabled:opacity-30 disabled:pointer-events-none"
                  title="Ảnh trước (A hoặc Phím mũi tên trái)"
                >
                  <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <polyline points="15 18 9 12 15 6" />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={() => moveTo(reviewIndex! + 1, 1)}
                  disabled={reviewIndex === displayOrderItems.length - 1}
                  className="absolute right-4 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-2xl border border-white/10 bg-zinc-900/70 text-white shadow-xl backdrop-blur-md transition hover:bg-zinc-800 disabled:opacity-30 disabled:pointer-events-none"
                  title="Ảnh tiếp theo (D hoặc Phím mũi tên phải)"
                >
                  <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </button>

                {/* Top-Right AI Metric Badges */}
                {!reviewZoom && (() => {
                  const currentAnalysis = analysisByPath.get(currentItem.file.relativePath);
                  const flag = classifyCullingFlag(currentItem.metrics, currentAnalysis, scoringConfig);
                  const overlay = FLAG_OVERLAY[flag];
                  return (
                    <div className="absolute right-4 top-4 flex flex-col items-end gap-2 pointer-events-none">
                      <div
                        className={`flex items-center gap-2 rounded-xl border px-3 py-1.5 backdrop-blur-md ${overlay.bg} ${overlay.border}`}
                      >
                        <div>
                          <p className={`font-mono text-[10px] font-bold uppercase tracking-wider ${overlay.text}`}>
                            {overlay.label}
                          </p>
                          {currentAnalysis && (
                            <p className={`text-xs font-semibold ${overlay.text}`}>
                              Điểm: {Math.round(currentAnalysis.overall_score * 100)}/100
                              {currentAnalysis.is_best_pick && " · ★ Đẹp nhất cụm"}
                            </p>
                          )}
                          {currentAnalysis && currentAnalysis.reject_reasons.length > 0 && (
                            <p className={`text-xs ${overlay.text}`}>
                              {currentAnalysis.reject_reasons
                                .map((reason) => REJECT_REASON_LABEL[reason])
                                .join(" · ")}
                            </p>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-zinc-950/80 px-3 py-1.5 backdrop-blur-md">
                        {currentAnalysis?.group_eyes ? (
                          <p className="text-xs text-zinc-300">
                            Ảnh tập thể · Nhắm mắt:{" "}
                            <span className="font-semibold text-white">
                              {currentAnalysis.group_eyes.closed}/{currentAnalysis.group_eyes.total} người (
                              {Math.round(
                                (100 * currentAnalysis.group_eyes.closed) /
                                  currentAnalysis.group_eyes.total
                              )}
                              %)
                            </span>
                          </p>
                        ) : (
                          <p className="text-xs text-zinc-300">
                            Mắt: <span className="font-semibold text-white">{EYE_LABEL[currentItem.metrics.eyeStatus]}</span>
                            {currentItem.metrics.earValue !== null &&
                              ` (EAR ${currentItem.metrics.earValue.toFixed(2)})`}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })()}
              </div>

              {/* Close-up Face Crops Sidebar (Right) */}
              {faceCrops.length > 0 && (
                <div className="flex w-72 shrink-0 flex-col border-l border-white/10 bg-zinc-950/90 backdrop-blur-xl">
                  <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-300 font-mono">
                      Bảng cận cảnh ({faceCrops.length} khuôn mặt)
                    </h3>
                  </div>
                  <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-3">
                    {currentItem.metrics.faces.map((face, index) => (
                      <div
                        key={index}
                        className="relative rounded-2xl border border-white/10 bg-zinc-900/60 p-3 transition-colors hover:border-white/20"
                      >
                        <span
                          className={`absolute -left-2 -top-2 flex h-6 w-6 items-center justify-center rounded-full border font-mono text-[10px] font-bold shadow ${
                            face.eyeStatus === "open"
                              ? "border-emerald-500/40 bg-emerald-950 text-emerald-300"
                              : face.eyeStatus === "squint"
                              ? "border-amber-500/40 bg-amber-950 text-amber-300"
                              : "border-white/20 bg-zinc-800 text-zinc-300"
                          }`}
                        >
                          {index + 1}
                        </span>
                        {faceCrops[index] && (
                          <img
                            src={faceCrops[index]}
                            alt={`Khuôn mặt ${index + 1}`}
                            width={160}
                            height={160}
                            className={`aspect-square h-auto w-full rounded-xl border object-cover ring-2 ${EYE_RING[face.eyeStatus]}`}
                          />
                        )}
                        <div className="mt-2 flex items-center justify-between text-xs">
                          <span className="text-zinc-400">Trạng thái mắt</span>
                          <span className="font-semibold text-white">{EYE_LABEL[face.eyeStatus]}</span>
                        </div>
                        <div className="mt-1 flex items-center justify-between text-xs">
                          <span className="text-zinc-400">Mở mắt / Độ nét</span>
                          <span className="font-mono font-semibold text-white">
                            {Math.round(face.eyeOpenScore * 100)}% / {Math.round(face.focusScore * 100)}%
                          </span>
                        </div>
                        {analysisByPath.get(currentItem.file.relativePath)?.faces[index]?.is_priority_subject && (
                          <p className="mt-1 text-[11px] font-semibold text-indigo-300">★ Chủ thể ưu tiên ({preset.label})</p>
                        )}
                        {!face.isMainSubject && (
                          <p className="mt-1 text-[11px] text-zinc-500">Người phụ — không tính khi chấm điểm</p>
                        )}
                        {face.isMainSubject &&
                          analysisByPath.get(currentItem.file.relativePath)?.faces[index]?.is_blinking && (
                            <p className="mt-1 text-[11px] font-semibold text-red-400">Được tính là nhắm mắt</p>
                          )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Bottom Filmstrip Section (Fixed Compact Height) */}
            <div className="shrink-0 border-t border-white/10 bg-zinc-950">
              <div className="flex items-center justify-between px-6 py-1.5 text-xs text-zinc-400">
                <span className="font-mono text-[11px] font-medium text-zinc-300">
                  {currentContext
                    ? `Cảnh ${currentContext.sceneIndex + 1} — ${
                        currentContext.burst
                          ? `Cụm ${currentContext.burst.items.length} ảnh`
                          : `${currentContext.scene.items.length} ảnh`
                      }`
                    : `${displayOrderItems.length} ảnh trong lượt duyệt này`}
                </span>
                <div className="flex items-center gap-3 font-mono text-[11px]">
                  <span className="text-zinc-200">{currentItem.file.file.name}</span>
                  {currentItem.metrics.faceCount > 1 && (
                    <span className="text-indigo-400">
                      • {currentItem.metrics.faceCount} khuôn mặt
                    </span>
                  )}
                  {!reviewZoom && (
                    <span className="text-zinc-500">
                      • Cuộn chuột hoặc nhấp đúp để zoom
                    </span>
                  )}
                </div>
              </div>

              {/* Thumbnails list */}
              <div className="flex gap-2 overflow-x-auto px-6 pb-2.5">
                {displayOrderItems.map((it, idx) => {
                  const path = it.file.relativePath;
                  const decision = decisions[path] ?? "yellow";
                  const isActive = idx === reviewIndex;
                  return (
                    <button
                      key={path}
                      ref={isActive ? activeThumbRef : undefined}
                      type="button"
                      onClick={() => selectReviewIndex(idx)}
                      className={`relative aspect-[3/2] h-14 shrink-0 overflow-hidden rounded-lg border transition ${
                        isActive
                          ? "border-2 border-indigo-500 ring-2 ring-indigo-500/30 opacity-100 scale-105"
                          : "border-white/10 opacity-60 hover:opacity-100"
                      }`}
                    >
                      {thumbnails[path] && (
                        <img
                          src={thumbnails[path]}
                          alt=""
                          width={200}
                          height={200}
                          loading="lazy"
                          decoding="async"
                          className="h-full w-full object-cover"
                        />
                      )}
                      {isActive && (
                        <span className="absolute right-1 top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-indigo-600 text-[10px] text-white">
                          ✓
                        </span>
                      )}
                      <span
                        className={`absolute bottom-1 right-1 h-2 w-2 rounded-full shadow ${DECISION_DOT[decision]}`}
                      />
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Bottom Keyboard Shortcuts Footer */}
            <div className="flex shrink-0 items-center justify-between border-t border-white/10 bg-black/95 px-6 py-2 text-xs">
              <div className="flex items-center gap-6">
                <span className="font-mono text-[11px] uppercase tracking-wider text-zinc-500">
                  Phím tắt
                </span>
                <span className="flex items-center gap-1.5 text-zinc-300">
                  <kbd className="rounded border border-white/20 bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-emerald-400 font-bold">
                    K
                  </kbd>
                  Giữ
                </span>
                <span className="flex items-center gap-1.5 text-zinc-300">
                  <kbd className="rounded border border-white/20 bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-amber-400 font-bold">
                    Y
                  </kbd>
                  Xem lại
                </span>
                <span className="flex items-center gap-1.5 text-zinc-300">
                  <kbd className="rounded border border-white/20 bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-rose-400 font-bold">
                    X
                  </kbd>
                  Loại
                </span>
                <span className="flex items-center gap-1.5 text-zinc-300">
                  <kbd className="rounded border border-white/20 bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-white">
                    A / D
                  </kbd>
                  Ảnh trước / tiếp
                </span>
                <span className="flex items-center gap-1.5 text-zinc-300">
                  <kbd className="rounded border border-white/20 bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-amber-300">
                    0-5
                  </kbd>
                  Sao
                </span>
                <span className="flex items-center gap-1.5 text-zinc-300">
                  <kbd className="rounded border border-white/20 bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-white">
                    6-9
                  </kbd>
                  Nhãn màu
                </span>
                <span className="flex items-center gap-1.5 text-zinc-300">
                  <kbd className="rounded border border-white/20 bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-white">
                    ⌘Z
                  </kbd>
                  Hoàn tác
                </span>
                <span className="flex items-center gap-1.5 text-zinc-300">
                  <kbd className="rounded border border-white/20 bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-white">
                    Esc
                  </kbd>
                  Quay lại lưới
                </span>
              </div>
              <span className="flex items-center gap-4 font-mono text-[11px] text-zinc-400">
                <RatingStars
                  value={ratings[currentItem.file.relativePath] ?? 0}
                  onChange={(rating) => setRatingFor([currentItem.file.relativePath], rating)}
                />
                <ColorLabelPicker
                  value={labels[currentItem.file.relativePath] ?? null}
                  onChange={(label) => setLabelFor([currentItem.file.relativePath], label)}
                />
                <span>
                  Đã chọn: <strong className="text-emerald-400">{counts.keep}</strong> • Tổng: <strong>{counts.total}</strong>
                </span>
              </span>
            </div>
          </div>,
          document.body
        )}

      {compareView && compareEntries.length >= 2 && (
        <CompareSurveyView
          initialMode={compareView.mode}
          pool={compareEntries}
          initialPaths={compareView.initialPaths}
          onDecide={(path, decision) => setDecisionFor([path], decision)}
          onRate={(path, rating) => setRatingFor([path], rating)}
          onLabel={(path, label) => setLabelFor([path], label)}
          onClose={() => setCompareView(null)}
        />
      )}
    </div>
  );
}