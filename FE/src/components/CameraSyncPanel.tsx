// Đồng bộ giờ nhiều máy ảnh (Sprint 1 – Image Engine) — dùng ở trang Cull (độ lệch áp trước khi
// gom buổi chụp + upload) và trang album (chỉnh lại sau upload qua PATCH /api/albums/:id/cameras).
// Mỗi dòng 1 thân máy: số ảnh, giờ ảnh đầu tiên theo đồng hồ máy -> sau khi cộng độ lệch.
import { useState } from "react";
import {
  formatOffset,
  parseOffsetInput,
  type CameraGroup,
  type CameraOffsets,
} from "../lib/cameraSync";

interface CameraSyncPanelProps {
  cameras: CameraGroup[];
  offsets: CameraOffsets;
  onChange: (cameraKey: string, offsetSeconds: number) => void | Promise<void>;
  /** Camera đang lưu (trang album gọi API) — khoá ô nhập của dòng đó. */
  busyKey?: string | null;
  error?: string | null;
  description?: string;
}

const timeFormat = new Intl.DateTimeFormat("vi-VN", {
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

function formatTime(ms: number | null): string {
  return ms === null ? "—" : timeFormat.format(new Date(ms));
}

function OffsetInput({
  value,
  disabled,
  onCommit,
  label,
}: {
  value: number;
  disabled: boolean;
  onCommit: (seconds: number) => void;
  label: string;
}) {
  // Ô nhập được mount lại (key theo giá trị) mỗi khi độ lệch đã lưu đổi — luôn hiện giá trị mới.
  const [text, setText] = useState(formatOffset(value));
  const [invalid, setInvalid] = useState(false);

  function commit() {
    const parsed = parseOffsetInput(text === "" ? "0" : text);
    if (parsed === null) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (parsed !== value) onCommit(parsed);
    else setText(formatOffset(value));
  }

  return (
    <div className="flex flex-col items-end">
      <input
        type="text"
        inputMode="text"
        value={text}
        disabled={disabled}
        aria-label={label}
        aria-invalid={invalid}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
        className={`w-28 rounded-lg border bg-zinc-950 px-2 py-1 text-right font-mono text-sm text-zinc-100 disabled:opacity-50 ${
          invalid ? "border-red-500" : "border-white/10"
        }`}
      />
      {invalid && <span className="mt-0.5 text-[11px] text-red-400">VD: -1:30 hoặc +2:00:05</span>}
    </div>
  );
}

export default function CameraSyncPanel({
  cameras,
  offsets,
  onChange,
  busyKey = null,
  error = null,
  description,
}: CameraSyncPanelProps) {
  if (cameras.length === 0) return null;
  // Máy chính = máy chụp ảnh sớm nhất (đã sắp sẵn) — làm mốc cho nút gợi ý.
  const main = cameras[0];

  return (
    <section aria-labelledby="camera-sync-heading" className="rounded-lg border border-white/10 bg-zinc-900 p-4">
      <h3 id="camera-sync-heading" className="text-sm font-semibold text-zinc-100">
        Đồng bộ giờ {cameras.length} máy ảnh
      </h3>
      <p className="mt-1 text-xs text-zinc-400">
        {description ??
          "Đồng hồ các máy thường lệch nhau — nhập độ lệch cho máy chạy sai giờ (âm = máy chạy nhanh). Định dạng phút:giây hoặc giờ:phút:giây."}
      </p>
      <ul className="mt-3 divide-y divide-white/5">
        {cameras.map((camera) => {
          const offset = offsets[camera.key] ?? 0;
          const syncedFirst = camera.firstCapturedMs === null ? null : camera.firstCapturedMs + offset * 1000;
          const suggestion =
            camera.key !== main.key && camera.firstCapturedMs !== null && main.firstCapturedMs !== null
              ? Math.round((main.firstCapturedMs + (offsets[main.key] ?? 0) * 1000 - camera.firstCapturedMs) / 1000)
              : null;
          return (
            <li key={camera.key} className="flex flex-wrap items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-sm text-zinc-100">
                  {camera.label}
                  {camera.key === main.key && cameras.length > 1 && (
                    <span className="ml-2 rounded bg-indigo-500/20 px-1.5 py-0.5 text-[10px] text-indigo-200">máy chính</span>
                  )}
                </p>
                <p className="font-mono text-[11px] text-zinc-500">
                  {camera.photoCount} ảnh · ảnh đầu {formatTime(camera.firstCapturedMs)}
                  {offset !== 0 && <> → {formatTime(syncedFirst)}</>}
                </p>
                {suggestion !== null && suggestion !== offset && Math.abs(suggestion) <= 7 * 24 * 3600 && (
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() => onChange(camera.key, suggestion)}
                    className="mt-1 text-[11px] text-indigo-300 hover:text-indigo-200 disabled:opacity-50"
                  >
                    Gợi ý: khớp ảnh đầu với máy chính ({formatOffset(suggestion)})
                  </button>
                )}
              </div>
              <OffsetInput
                key={`${camera.key}:${offset}`}
                value={offset}
                disabled={busyKey !== null}
                label={`Độ lệch giờ của ${camera.label}`}
                onCommit={(seconds) => onChange(camera.key, seconds)}
              />
            </li>
          );
        })}
      </ul>
      {error && <p className="mt-2 text-xs text-red-400">{error}</p>}
    </section>
  );
}
