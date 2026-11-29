// Sprint 5 — so sánh Trước / Sau: kéo thanh giữa (chuột, chạm) hoặc dùng phím ←/→ trên thanh
// trượt. Ảnh "Sau" phủ lên, cắt theo clip-path — 2 ảnh luôn trùng khung (cùng object-contain).
import { useId, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

interface Props {
  beforeSrc: string;
  afterSrc: string;
  beforeLabel?: string;
  afterLabel?: string;
  className?: string;
}

export default function BeforeAfterSlider({
  beforeSrc,
  afterSrc,
  beforeLabel = "Trước",
  afterLabel = "Sau",
  className = "",
}: Props) {
  const id = useId();
  const [position, setPosition] = useState(50);
  const frameRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);

  function moveTo(clientX: number) {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    setPosition(Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)));
  }

  function handlePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    draggingRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    moveTo(e.clientX);
  }

  return (
    <div className={`flex flex-col gap-2 ${className}`}>
      <div
        ref={frameRef}
        onPointerDown={handlePointerDown}
        onPointerMove={(e) => draggingRef.current && moveTo(e.clientX)}
        onPointerUp={() => (draggingRef.current = false)}
        onPointerCancel={() => (draggingRef.current = false)}
        className="relative min-h-0 flex-1 touch-none select-none overflow-hidden rounded-xl bg-black"
      >
        <img src={beforeSrc} alt={beforeLabel} draggable={false} className="absolute inset-0 h-full w-full object-contain" />
        <img
          src={afterSrc}
          alt={afterLabel}
          draggable={false}
          className="absolute inset-0 h-full w-full object-contain"
          style={{ clipPath: `inset(0 0 0 ${position}%)` }}
        />
        <div className="pointer-events-none absolute inset-y-0" style={{ left: `${position}%` }}>
          <div className="h-full w-0.5 -translate-x-1/2 bg-white shadow-[0_0_6px_rgba(0,0,0,0.6)]" />
          <div className="absolute top-1/2 flex size-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-white bg-black/60 text-xs text-white">
            ⇆
          </div>
        </div>
        <span className="pointer-events-none absolute left-2 top-2 rounded bg-black/70 px-2 py-0.5 text-xs font-medium text-white">
          {beforeLabel}
        </span>
        <span className="pointer-events-none absolute right-2 top-2 rounded bg-black/70 px-2 py-0.5 text-xs font-medium text-white">
          {afterLabel}
        </span>
      </div>
      <label htmlFor={`${id}-range`} className="sr-only">
        Vị trí thanh so sánh trước / sau
      </label>
      <input
        id={`${id}-range`}
        type="range"
        min={0}
        max={100}
        value={Math.round(position)}
        onChange={(e) => setPosition(Number(e.target.value))}
        className="w-full accent-white"
      />
    </div>
  );
}
