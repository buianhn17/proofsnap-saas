// Sprint 2 — Compare View và Survey View cho màn hình culling (kiểu Lightroom/Photo Mechanic):
// - Compare: 2 ảnh cạnh nhau — "Chọn" (ảnh đang giữ làm chuẩn) bên trái, "Ứng viên" bên phải.
//   ←/→ đổi ứng viên trong nhóm, ↑/Enter đưa ứng viên lên làm "Chọn" — đấu loại lần lượt để
//   tìm khung đẹp nhất chùm burst.
// - Survey: 2-12 ảnh cùng lúc trên 1 màn hình, bỏ dần ảnh kém ra khỏi bảng (phím /).
// Zoom ĐỒNG BỘ: cuộn/kéo ở 1 ô thì mọi ô zoom/pan cùng 1 điểm tương đối (so nét mắt cùng chỗ
// trên các khung). Phím L tắt đồng bộ để zoom riêng từng ô. Khi phóng to, ảnh gốc (file local)
// được nạp thay cho bản preview để soi nét thật.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { useFocusTrap } from "../../lib/useFocusTrap";
import type { ColorLabel } from "../../lib/culling/cullHistory";
import type { CullingFlag } from "../../lib/culling/cullingFlag";
import { LABEL_KEYS, LABEL_NAME, LABEL_ORDER, LABEL_SWATCH, SURVEY_MAX } from "./cullLabels";

export interface CompareEntry {
  path: string;
  name: string;
  previewSrc?: string;
  file: File;
  /** Trình duyệt tự decode được file gốc (JPG) — RAW-only thì chỉ zoom trên preview. */
  canZoomOriginal: boolean;
  decision: CullingFlag;
  rating: number;
  label: ColorLabel | null;
  /** 0-100. */
  aiScore: number | null;
  isBestPick: boolean;
  rejectReasons: string[];
}

export type CompareMode = "compare" | "survey";

interface Props {
  initialMode: CompareMode;
  /** Nhóm ảnh để duyệt (theo thứ tự hiển thị). */
  pool: CompareEntry[];
  /** compare: [chọn, ứng viên]; survey: các ảnh hiện trên bảng. */
  initialPaths: string[];
  onDecide: (path: string, decision: CullingFlag) => void;
  onRate: (path: string, rating: number) => void;
  onLabel: (path: string, label: ColorLabel | null) => void;
  onClose: () => void;
}

interface Zoom {
  scale: number;
  /** Dịch chuyển theo tỉ lệ kích thước ô (0.1 = 10% bề rộng ô) — dùng chung được cho mọi ô. */
  tx: number;
  ty: number;
}

const IDENTITY: Zoom = { scale: 1, tx: 0, ty: 0 };
const MAX_SCALE = 8;
const KEY_ZOOM_SCALE = 2.5;
/** Từ mức zoom này trở lên mới nạp ảnh gốc — preview ~2000px đủ nét cho zoom nhẹ. */
const LOAD_ORIGINAL_ABOVE = 1.6;
const WHEEL_SENSITIVITY = 0.0018;

const DECISION_STYLE: Record<CullingFlag, { badge: string; label: string }> = {
  green: { badge: "bg-emerald-600 text-white", label: "Giữ" },
  yellow: { badge: "bg-amber-500 text-white", label: "Xem lại" },
  red: { badge: "bg-red-600 text-white", label: "Loại" },
};

function clampZoom(zoom: Zoom): Zoom {
  const scale = Math.min(Math.max(zoom.scale, 1), MAX_SCALE);
  if (scale === 1) return IDENTITY;
  // Không cho kéo ảnh ra hẳn khỏi ô: mép ảnh không vượt quá mép ô.
  const limit = (scale - 1) / 2;
  return {
    scale,
    tx: Math.min(Math.max(zoom.tx, -limit), limit),
    ty: Math.min(Math.max(zoom.ty, -limit), limit),
  };
}

/** Zoom quanh 1 điểm (px, py: vị trí con trỏ so với tâm ô, theo tỉ lệ kích thước ô). */
function zoomAround(prev: Zoom, nextScale: number, px: number, py: number): Zoom {
  const localX = (px - prev.tx) / prev.scale;
  const localY = (py - prev.ty) / prev.scale;
  return clampZoom({ scale: nextScale, tx: px - localX * nextScale, ty: py - localY * nextScale });
}

export function RatingStars({
  value,
  onChange,
  size = "text-sm",
}: {
  value: number;
  onChange?: (rating: number) => void;
  size?: string;
}) {
  return (
    <span className={`inline-flex items-center ${size}`} aria-label={`${value} sao`}>
      {[1, 2, 3, 4, 5].map((star) => (
        <button
          key={star}
          type="button"
          disabled={!onChange}
          onClick={(e) => {
            e.stopPropagation();
            // Bấm lại đúng số sao đang có -> bỏ sao (như Lightroom).
            onChange?.(value === star ? 0 : star);
          }}
          title={onChange ? `${star} sao (phím ${star}; 0 để bỏ)` : undefined}
          className={`px-px leading-none ${star <= value ? "text-amber-300" : "text-zinc-600"} ${
            onChange ? "hover:text-amber-200" : "cursor-default"
          }`}
        >
          ★
        </button>
      ))}
    </span>
  );
}

export function ColorLabelPicker({
  value,
  onChange,
}: {
  value: ColorLabel | null;
  onChange: (label: ColorLabel | null) => void;
}) {
  return (
    <span className="inline-flex items-center gap-1">
      {LABEL_ORDER.map((label, index) => (
        <button
          key={label}
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onChange(value === label ? null : label);
          }}
          title={`Nhãn ${LABEL_NAME[label]}${index < 4 ? ` (phím ${index + 6})` : ""}`}
          className={`h-3.5 w-3.5 rounded-sm ${LABEL_SWATCH[label]} ${
            value === label ? "ring-2 ring-white ring-offset-1 ring-offset-zinc-950" : "opacity-40 hover:opacity-90"
          }`}
        />
      ))}
    </span>
  );
}

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)
  );
}

export default function CompareSurveyView({
  initialMode,
  pool,
  initialPaths,
  onDecide,
  onRate,
  onLabel,
  onClose,
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useFocusTrap(dialogRef);
  useEffect(() => {
    const previous = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  const entryByPath = useMemo(() => new Map(pool.map((entry) => [entry.path, entry])), [pool]);
  const poolPaths = useMemo(() => pool.map((entry) => entry.path), [pool]);

  const [mode, setMode] = useState<CompareMode>(initialMode);
  const [comparePaths, setComparePaths] = useState<[string, string]>(() => {
    const select = initialPaths[0] ?? poolPaths[0];
    const candidate =
      initialPaths[1] ?? poolPaths[(poolPaths.indexOf(select) + 1) % poolPaths.length] ?? select;
    return [select, candidate];
  });
  const [activeSide, setActiveSide] = useState<0 | 1>(1);
  const [surveyPaths, setSurveyPaths] = useState<string[]>(() =>
    (initialPaths.length > 0 ? initialPaths : poolPaths).slice(0, SURVEY_MAX)
  );
  const [surveyActive, setSurveyActive] = useState<string | null>(() => initialPaths[0] ?? poolPaths[0] ?? null);

  const visiblePaths = useMemo(
    () => (mode === "compare" ? [...comparePaths] : surveyPaths).filter((path) => entryByPath.has(path)),
    [mode, comparePaths, surveyPaths, entryByPath]
  );
  const activePath = mode === "compare" ? comparePaths[activeSide] : surveyActive;

  // --- Zoom (đồng bộ hoặc riêng từng ô) ---
  const [synced, setSynced] = useState(true);
  const [sharedZoom, setSharedZoom] = useState<Zoom>(IDENTITY);
  const [paneZoom, setPaneZoom] = useState<Record<string, Zoom>>({});
  const zoomOf = useCallback(
    (path: string) => (synced ? sharedZoom : paneZoom[path] ?? IDENTITY),
    [synced, sharedZoom, paneZoom]
  );
  const updateZoom = useCallback(
    (path: string, update: (prev: Zoom) => Zoom) => {
      if (synced) setSharedZoom((prev) => update(prev));
      else setPaneZoom((prev) => ({ ...prev, [path]: update(prev[path] ?? IDENTITY) }));
    },
    [synced]
  );
  const resetZoom = useCallback(() => {
    setSharedZoom(IDENTITY);
    setPaneZoom({});
  }, []);
  const anyZoomed = visiblePaths.some((path) => zoomOf(path).scale > 1);

  function toggleSync() {
    // Tắt đồng bộ: mỗi ô giữ mức zoom chung hiện tại rồi chỉnh riêng. Bật lại: theo ô đang chọn.
    if (synced) {
      setPaneZoom(Object.fromEntries(visiblePaths.map((path) => [path, sharedZoom])));
    } else if (activePath) {
      setSharedZoom(paneZoom[activePath] ?? IDENTITY);
    }
    setSynced((prev) => !prev);
  }

  // Nạp ảnh gốc cho ô đang phóng to đủ lớn; huỷ object URL khi zoom ra/đổi ảnh/đóng.
  const [originalUrls, setOriginalUrls] = useState<Record<string, string>>({});
  const wantOriginal = useMemo(
    () =>
      visiblePaths.filter(
        (path) => zoomOf(path).scale >= LOAD_ORIGINAL_ABOVE && entryByPath.get(path)?.canZoomOriginal
      ),
    [visiblePaths, zoomOf, entryByPath]
  );
  const wantKey = wantOriginal.join("\n");
  useEffect(() => {
    if (!wantKey) {
      setOriginalUrls({});
      return;
    }
    const created: Record<string, string> = {};
    for (const path of wantKey.split("\n")) {
      const entry = entryByPath.get(path);
      if (entry) created[path] = URL.createObjectURL(entry.file);
    }
    setOriginalUrls(created);
    return () => Object.values(created).forEach((url) => URL.revokeObjectURL(url));
    // entryByPath đổi mỗi lần quyết định đổi — chỉ tạo lại URL khi tập ảnh cần gốc đổi.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantKey]);

  // Wheel phải là listener non-passive để chặn Ctrl+cuộn (pinch trackpad) zoom cả trang.
  const stageRef = useRef<HTMLDivElement>(null);
  const updateZoomRef = useRef(updateZoom);
  useEffect(() => {
    updateZoomRef.current = updateZoom;
  }, [updateZoom]);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    function handleWheel(e: WheelEvent) {
      const pane = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-pane-path]");
      if (!pane) return;
      e.preventDefault();
      const rect = pane.getBoundingClientRect();
      const px = (e.clientX - rect.left - rect.width / 2) / rect.width;
      const py = (e.clientY - rect.top - rect.height / 2) / rect.height;
      const factor = Math.exp(-e.deltaY * WHEEL_SENSITIVITY);
      updateZoomRef.current(pane.dataset.panePath!, (prev) => zoomAround(prev, prev.scale * factor, px, py));
    }
    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, []);

  const dragRef = useRef<{ path: string; x: number; y: number; w: number; h: number; origin: Zoom } | null>(null);
  function handlePointerDown(path: string, e: ReactPointerEvent<HTMLDivElement>) {
    if (mode === "compare") setActiveSide(comparePaths[0] === path ? 0 : 1);
    else setSurveyActive(path);
    const zoom = zoomOf(path);
    if (zoom.scale <= 1) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = e.currentTarget.getBoundingClientRect();
    dragRef.current = { path, x: e.clientX, y: e.clientY, w: rect.width, h: rect.height, origin: zoom };
  }
  function handlePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const { origin } = drag;
    updateZoom(drag.path, () =>
      clampZoom({
        ...origin,
        tx: origin.tx + (e.clientX - drag.x) / drag.w,
        ty: origin.ty + (e.clientY - drag.y) / drag.h,
      })
    );
  }
  function handlePointerUp() {
    dragRef.current = null;
  }
  function handleDoubleClick(path: string, e: ReactMouseEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = (e.clientX - rect.left - rect.width / 2) / rect.width;
    const py = (e.clientY - rect.top - rect.height / 2) / rect.height;
    updateZoom(path, (prev) => (prev.scale > 1 ? IDENTITY : zoomAround(prev, KEY_ZOOM_SCALE, px, py)));
  }

  // --- Điều hướng ---
  function nextInPool(from: string, direction: 1 | -1, exclude: string): string | null {
    let index = poolPaths.indexOf(from);
    for (let step = 0; step < poolPaths.length; step += 1) {
      index += direction;
      if (index < 0 || index >= poolPaths.length) return null;
      if (poolPaths[index] !== exclude) return poolPaths[index];
    }
    return null;
  }

  function moveCandidate(direction: 1 | -1) {
    const [select, candidate] = comparePaths;
    const next = nextInPool(candidate, direction, select);
    if (next) {
      setComparePaths([select, next]);
      setActiveSide(1);
    }
  }

  function promoteCandidate() {
    const [, candidate] = comparePaths;
    const next = nextInPool(candidate, 1, candidate) ?? nextInPool(candidate, -1, candidate) ?? candidate;
    setComparePaths([candidate, next]);
    setActiveSide(1);
  }

  function removeFromSurvey(path: string) {
    if (surveyPaths.length <= 1) return;
    const index = surveyPaths.indexOf(path);
    const remaining = surveyPaths.filter((p) => p !== path);
    setSurveyPaths(remaining);
    setSurveyActive(remaining[Math.min(index, remaining.length - 1)]);
  }

  function switchMode(next: CompareMode) {
    if (next === mode) return;
    if (next === "survey") {
      setSurveyPaths([...comparePaths].filter((p, i, arr) => arr.indexOf(p) === i));
      setSurveyActive(comparePaths[activeSide]);
    } else {
      const select = surveyActive ?? surveyPaths[0];
      const candidate =
        surveyPaths.find((p) => p !== select) ?? nextInPool(select, 1, select) ?? select;
      setComparePaths([select, candidate]);
      setActiveSide(1);
    }
    setMode(next);
  }

  const handlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  handlerRef.current = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return;
    const path = activePath;
    const entry = path ? entryByPath.get(path) : undefined;
    const key = e.key;
    if ((key === "Enter" || key === " ") &&
      e.target instanceof Element && e.target.closest("button, a[href], [role=button]")) return;
    if (key === "Escape") {
      e.preventDefault();
      if (anyZoomed) resetZoom();
      else onClose();
      return;
    }
    if (key === "ArrowRight" || key === "ArrowLeft") {
      e.preventDefault();
      const direction = key === "ArrowRight" ? 1 : -1;
      if (mode === "compare") moveCandidate(direction);
      else if (surveyActive) {
        const index = surveyPaths.indexOf(surveyActive) + direction;
        if (index >= 0 && index < surveyPaths.length) setSurveyActive(surveyPaths[index]);
      }
      return;
    }
    if (mode === "compare" && (key === "ArrowUp" || key === "Enter")) {
      e.preventDefault();
      promoteCandidate();
      return;
    }
    if (mode === "compare" && key.toLowerCase() === "v") {
      e.preventDefault();
      setActiveSide((side) => (side === 0 ? 1 : 0));
      return;
    }
    const lower = key.toLowerCase();
    if (lower === "c") return switchMode("compare");
    if (lower === "n") return switchMode("survey");
    if (lower === "l") return toggleSync();
    if (lower === "z" && path) {
      updateZoom(path, (prev) => (prev.scale > 1 ? IDENTITY : clampZoom({ scale: KEY_ZOOM_SCALE, tx: 0, ty: 0 })));
      return;
    }
    if (!path || !entry) return;
    if (mode === "survey" && (key === "/" || key === "Delete")) {
      e.preventDefault();
      removeFromSurvey(path);
      return;
    }
    if (lower === "k") return onDecide(path, "green");
    if (lower === "y") return onDecide(path, "yellow");
    if (lower === "x") return onDecide(path, "red");
    if (/^[0-5]$/.test(key)) return onRate(path, Number(key));
    if (LABEL_KEYS[key]) {
      const label = LABEL_KEYS[key];
      onLabel(path, entry.label === label ? null : label);
    }
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => handlerRef.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const columns = mode === "compare" ? 2 : Math.ceil(Math.sqrt(visiblePaths.length));
  const rows = Math.ceil(visiblePaths.length / columns);

  function renderPane(path: string, index: number) {
    const entry = entryByPath.get(path);
    if (!entry) return null;
    const zoom = zoomOf(path);
    const isActive = path === activePath;
    const src = originalUrls[path] ?? entry.previewSrc;
    const roleLabel = mode === "compare" ? (index === 0 ? "CHỌN" : "ỨNG VIÊN") : null;
    return (
      <div
        key={`${mode}-${index}-${path}`}
        className={`relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border-2 bg-black ${
          isActive ? "border-indigo-500" : "border-white/10"
        }`}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 bg-zinc-950/90 px-3 py-1.5 text-xs">
          <span className="flex min-w-0 items-center gap-2">
            {roleLabel && (
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wider ${
                  index === 0 ? "bg-white text-zinc-950" : "bg-indigo-500 text-white"
                }`}
              >
                {roleLabel}
              </span>
            )}
            <span className="truncate font-mono text-zinc-200">{entry.name}</span>
            {entry.isBestPick && <span className="text-indigo-300">★ Đẹp nhất cụm</span>}
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {entry.aiScore !== null && <span className="font-mono text-zinc-400">AI {entry.aiScore}</span>}
            <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${DECISION_STYLE[entry.decision].badge}`}>
              {DECISION_STYLE[entry.decision].label}
            </span>
            {mode === "survey" && surveyPaths.length > 1 && (
              <button
                type="button"
                onClick={() => removeFromSurvey(path)}
                title="Bỏ khỏi bảng (phím /)"
                className="rounded px-1 text-zinc-400 hover:bg-white/10 hover:text-white"
              >
                ✕
              </button>
            )}
          </span>
        </div>
        <div
          data-pane-path={path}
          onPointerDown={(e) => handlePointerDown(path, e)}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onDoubleClick={(e) => handleDoubleClick(path, e)}
          className={`relative min-h-0 flex-1 select-none overflow-hidden ${
            zoom.scale > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in"
          }`}
        >
          {src && (
            <img
              src={src}
              alt={entry.name}
              draggable={false}
              className="absolute inset-0 h-full w-full object-contain"
              style={{
                transform: `translate(${zoom.tx * 100}%, ${zoom.ty * 100}%) scale(${zoom.scale})`,
                transition: dragRef.current ? "none" : "transform 120ms cubic-bezier(0.22, 1, 0.36, 1)",
              }}
            />
          )}
          {entry.rejectReasons.length > 0 && (
            <span className="pointer-events-none absolute left-2 top-2 rounded bg-rose-950/80 px-2 py-0.5 text-[11px] text-rose-200">
              AI: {entry.rejectReasons.join(" · ")}
            </span>
          )}
          {zoom.scale > 1 && (
            <span className="pointer-events-none absolute bottom-2 left-2 rounded bg-black/70 px-2 py-0.5 font-mono text-[10px] text-white">
              {zoom.scale.toFixed(1)}×{originalUrls[path] ? " · gốc" : ""}
            </span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 bg-zinc-950/90 px-3 py-1.5">
          <RatingStars value={entry.rating} onChange={(rating) => onRate(path, rating)} />
          <ColorLabelPicker value={entry.label} onChange={(label) => onLabel(path, label)} />
          <span className="flex items-center gap-1">
            {(["green", "yellow", "red"] as const).map((decision) => (
              <button
                key={decision}
                type="button"
                onClick={() => onDecide(path, decision)}
                className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                  entry.decision === decision
                    ? DECISION_STYLE[decision].badge
                    : "border border-white/10 text-zinc-400 hover:bg-white/10"
                }`}
              >
                {DECISION_STYLE[decision].label}
              </button>
            ))}
          </span>
        </div>
      </div>
    );
  }

  return createPortal(
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="So sánh ảnh đã duyệt" className="fixed inset-0 z-[110] flex flex-col bg-[#090a0f] text-slate-100">
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-white/10 bg-zinc-950/90 px-4">
        <div className="flex items-center gap-2 text-xs">
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            className="rounded-lg px-2 py-1 text-zinc-400 hover:bg-white/10 hover:text-white"
            title="Đóng (Esc)"
          >
            ← Đóng
          </button>
          {(["compare", "survey"] as const).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => switchMode(value)}
              className={`rounded-full border px-3 py-1 font-mono tracking-wider ${
                mode === value ? "border-white bg-white text-zinc-950" : "border-white/10 text-zinc-400 hover:bg-zinc-800"
              }`}
            >
              {value === "compare" ? "So sánh (C)" : `Survey (N) · ${surveyPaths.length}`}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-3 text-xs">
          <span className="font-mono text-zinc-500">{pool.length} ảnh trong nhóm</span>
          <button
            type="button"
            onClick={toggleSync}
            className={`rounded-full border px-3 py-1 font-mono tracking-wider ${
              synced
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                : "border-white/10 text-zinc-400 hover:text-white"
            }`}
          >
            Zoom đồng bộ (L): {synced ? "Bật" : "Tắt"}
          </button>
          {anyZoomed && (
            <button type="button" onClick={resetZoom} className="text-zinc-400 hover:text-white">
              Vừa khung
            </button>
          )}
        </div>
      </div>

      <div
        ref={stageRef}
        className="grid min-h-0 flex-1 gap-2 p-2"
        style={{
          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
        }}
      >
        {visiblePaths.map((path, index) => renderPane(path, index))}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-1 border-t border-white/10 bg-black/95 px-4 py-2 font-mono text-[11px] text-zinc-400">
        {mode === "compare" ? (
          <>
            <span><kbd className="text-white">← →</kbd> đổi ứng viên</span>
            <span><kbd className="text-white">↑ / Enter</kbd> ứng viên thành ảnh chọn</span>
            <span><kbd className="text-white">V</kbd> đổi ô đang chọn</span>
          </>
        ) : (
          <>
            <span><kbd className="text-white">← →</kbd> đổi ô</span>
            <span><kbd className="text-white">/</kbd> bỏ khỏi bảng</span>
          </>
        )}
        <span><kbd className="text-emerald-400">K</kbd>/<kbd className="text-amber-400">Y</kbd>/<kbd className="text-rose-400">X</kbd> giữ/xem lại/loại</span>
        <span><kbd className="text-white">0-5</kbd> sao</span>
        <span><kbd className="text-white">6-9</kbd> nhãn màu</span>
        <span><kbd className="text-white">Z</kbd> / cuộn / nhấp đúp: zoom</span>
        <span><kbd className="text-white">⌘Z</kbd> hoàn tác</span>
      </div>
    </div>,
    document.body
  );
}
