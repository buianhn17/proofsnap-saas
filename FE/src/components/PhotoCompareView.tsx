// Bước 2.3 — xem 2 ảnh cạnh nhau, phóng to/kéo đồng bộ (bật/tắt được qua "Đồng bộ Zoom/Pan").
// Mỗi ảnh vẫn tải qua đúng URL /view hiện có (proxy watermark theo phiên khách đang đăng
// nhập) — không có xử lý watermark riêng ở đây, tự động đúng theo từng khách.

import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useClientDialog } from "../lib/useClientDialog";

interface ComparePhoto {
  id: string;
  original_base_filename: string;
  created_at: string;
}

interface PhotoCompareViewProps {
  albumId: string;
  left: ComparePhoto;
  right: ComparePhoto;
  onClose: () => void;
  isSelected: (photoId: string) => boolean;
  selectionDisabled?: (photoId: string) => boolean;
  onToggleSelect?: (photoId: string) => void;
}

const MIN_SCALE = 1;
const MAX_SCALE = 4;

interface Transform {
  scale: number;
  x: number;
  y: number;
}

const IDENTITY: Transform = { scale: 1, x: 0, y: 0 };

function clampTransform(transform: Transform): Transform {
  const limit = (transform.scale - 1) * 50;
  return {
    scale: transform.scale,
    x: Math.max(-limit, Math.min(limit, transform.x)),
    y: Math.max(-limit, Math.min(limit, transform.y)),
  };
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString("vi-VN");
}

export default function PhotoCompareView({
  albumId,
  left,
  right,
  onClose,
  isSelected,
  onToggleSelect,
  selectionDisabled,
}: PhotoCompareViewProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useClientDialog(dialogRef, closeRef, onClose);
  const [synced, setSynced] = useState(true);
  const [sharedTransform, setSharedTransform] = useState<Transform>(IDENTITY);
  const [leftTransform, setLeftTransform] = useState<Transform>(IDENTITY);
  const [rightTransform, setRightTransform] = useState<Transform>(IDENTITY);
  const dragState = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origin: Transform;
  } | null>(null);

  function getTransform(side: "left" | "right"): Transform {
    if (synced) return sharedTransform;
    return side === "left" ? leftTransform : rightTransform;
  }

  function setTransform(side: "left" | "right", updater: (prev: Transform) => Transform) {
    const update = (previous: Transform) => clampTransform(updater(previous));
    if (synced) {
      setSharedTransform(update);
    } else if (side === "left") {
      setLeftTransform(update);
    } else {
      setRightTransform(update);
    }
  }

  function handlePointerDown(side: "left" | "right", e: ReactPointerEvent<HTMLDivElement>) {
    if (getTransform(side).scale <= 1 || e.button !== 0 || dragState.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragState.current = {
      pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, origin: getTransform(side),
    };
  }

  function handlePointerMove(side: "left" | "right", e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragState.current;
    if (drag?.pointerId !== e.pointerId) return;
    const x = drag.origin.x + ((e.clientX - drag.startX) / e.currentTarget.clientWidth) * 100;
    const y = drag.origin.y + ((e.clientY - drag.startY) / e.currentTarget.clientHeight) * 100;
    setTransform(side, (prev) => ({ ...prev, x, y }));
  }

  function handlePointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (dragState.current?.pointerId === e.pointerId) dragState.current = null;
  }

  function zoomBy(side: "left" | "right", delta: number) {
    setTransform(side, (prev) => {
      const nextScale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, prev.scale + delta));
      return nextScale === MIN_SCALE ? IDENTITY : { ...prev, scale: nextScale };
    });
  }

  function toggleSynced() {
    if (synced) {
      setLeftTransform(sharedTransform);
      setRightTransform(sharedTransform);
    } else {
      setSharedTransform(leftTransform);
    }
    setSynced(!synced);
  }

  function photoUrl(photoId: string) {
    return `${import.meta.env.VITE_API_BASE_URL ?? ""}/api/public/albums/${albumId}/photos/${photoId}/view`;
  }

  const panels: { side: "left" | "right"; photo: ComparePhoto; label: string }[] = [
    { side: "left", photo: left, label: "Chọn trái" },
    { side: "right", photo: right, label: "Chọn phải" },
  ];

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="So sánh hai ảnh" className="fixed inset-0 z-50 flex flex-col bg-zinc-950">
      <div className="flex min-h-16 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/10 bg-zinc-900 px-3 py-2 sm:px-6">
        <button
          type="button"
          ref={closeRef}
          onClick={onClose}
          className="text-sm font-medium text-zinc-400 hover:text-zinc-100"
        >
          ← Quay lại xem lưới
        </button>
        <div className="text-center">
          <p className="text-lg font-semibold text-zinc-100">So sánh chi tiết</p>
          {onToggleSelect && <p className="text-xs text-zinc-400">Chọn 1 trong 2 ảnh để giữ lại</p>}
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm text-zinc-400">Đồng bộ Zoom/Pan</span>
          <button
            type="button"
            role="switch"
            aria-checked={synced}
            aria-label="Đồng bộ Zoom/Pan giữa hai ảnh"
            onClick={toggleSynced}
            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
              synced ? "bg-indigo-500" : "bg-zinc-700"
            }`}
          >
            <span
              className={`inline-block size-5 transform rounded-full bg-white transition-transform ${
                synced ? "translate-x-5" : "translate-x-0.5"
              }`}
            />
          </button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 grid-rows-2 gap-px bg-zinc-700 sm:grid-cols-2 sm:grid-rows-1">
        {panels.map(({ side, photo, label }) => {
          const transform = getTransform(side);
          const selected = isSelected(photo.id);
          return (
            <div key={photo.id} className="flex min-h-0 min-w-0 flex-col bg-zinc-950">
              <div
                className="relative min-h-0 flex-1 overflow-hidden"
                style={{ cursor: transform.scale > 1 ? "grab" : "default", touchAction: transform.scale > 1 ? "none" : "auto" }}
                onPointerDown={(e) => handlePointerDown(side, e)}
                onPointerMove={(e) => handlePointerMove(side, e)}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                onLostPointerCapture={handlePointerUp}
              >
                <img
                  src={photoUrl(photo.id)}
                  alt={photo.original_base_filename}
                  draggable={false}
                  width={1600}
                  height={1067}
                  className="h-full w-full select-none object-contain"
                  style={{
                    transform: `translate(${transform.x}%, ${transform.y}%) scale(${transform.scale})`,
                    transformOrigin: "center center",
                  }}
                />
              </div>
              <div role="group" aria-label={`Thu phóng và di chuyển ${photo.original_base_filename}`}
                className="flex flex-wrap items-center justify-center gap-0.5 bg-zinc-900 px-1 text-zinc-200">

                  <button
                    type="button"
                    onClick={() => zoomBy(side, -0.5)}
                    aria-label="Thu nhỏ"
                    disabled={transform.scale <= MIN_SCALE}
                    className="size-11 rounded hover:bg-zinc-800 disabled:opacity-30"
                  >
                    −
                  </button>
                  <span aria-live="polite" className="w-9 text-center text-xs tabular-nums text-zinc-400">
                    {transform.scale.toFixed(1)}x
                  </span>
                  <button
                    type="button"
                    onClick={() => zoomBy(side, 0.5)}
                    aria-label="Phóng to"
                    disabled={transform.scale >= MAX_SCALE}
                    className="size-11 rounded hover:bg-zinc-800 disabled:opacity-30"
                  >
                    +
                  </button>
                {([
                  ["←", "Di chuyển ảnh sang trái", -10, 0],
                  ["→", "Di chuyển ảnh sang phải", 10, 0],
                  ["↑", "Di chuyển ảnh lên", 0, -10],
                  ["↓", "Di chuyển ảnh xuống", 0, 10],
                ] as const).map(([icon, name, dx, dy]) => (
                  <button key={name} type="button" aria-label={name}
                    disabled={transform.scale === MIN_SCALE}
                    onClick={() => setTransform(side, (prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }))}
                    className="size-11 rounded hover:bg-zinc-800 disabled:opacity-30">
                    {icon}
                  </button>
                ))}
                <button type="button" aria-label="Đặt lại khung nhìn"
                  onClick={() => setTransform(side, () => IDENTITY)}
                  className="size-11 rounded hover:bg-zinc-800">↺</button>
              </div>
              <div className="flex items-center justify-between border-t border-white/10 bg-zinc-900 px-4 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm text-zinc-100">{photo.original_base_filename}</p>
                  <p className="text-xs text-zinc-500">Ngày chụp: {formatDate(photo.created_at)}</p>
                </div>
                {onToggleSelect && <button
                  type="button"
                  aria-pressed={selected}
                  disabled={selectionDisabled?.(photo.id)}
                  onClick={() => onToggleSelect(photo.id)}
                  className={`shrink-0 rounded-lg border px-4 py-2 text-sm font-semibold disabled:opacity-50 ${
                    selected
                      ? "border-indigo-500 bg-indigo-500 text-white"
                      : "border-white/10 text-zinc-100 hover:bg-zinc-800"
                  }`}
                >
                  {selected ? "✓ Đã chọn" : label}
                </button>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
