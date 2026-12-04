import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { getPresetLabel, COMPRESSION_PRESETS } from "../lib/compressionPresets";
import { getErrorMessage } from "../lib/errors";
import { STORAGE_POLICIES, type StoragePolicy } from "../lib/storagePolicy";
import type { Album } from "../lib/types";
import { useEscapeKey } from "../lib/useEscapeKey";
import { useFocusTrap } from "../lib/useFocusTrap";
import { PIN_PATTERN } from "../lib/validation";
import ActionSheet from "./ios/ActionSheet";
import SwitchField from "./SwitchField";

const input = "min-h-11 w-full rounded-lg border border-white/15 bg-zinc-900 px-3 text-sm text-white placeholder:text-zinc-500 focus-visible:border-indigo-400 focus-visible:outline-none [color-scheme:dark]";
const field = "grid min-w-0 gap-1.5 text-sm font-medium text-zinc-200";

function localDateTime(iso: string | null) {
  if (!iso) return "";
  const date = new Date(iso);
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function readSettings(album: Album) {
  return {
    name: album.name,
    pin_enabled: album.pin_enabled,
    max_selectable_photos: album.max_selectable_photos?.toString() ?? "",
    selection_deadline: localDateTime(album.selection_deadline),
    watermark_enabled: album.watermark_enabled,
    is_minor_album: album.is_minor_album,
    compression_preset_id: album.compression_preset_id,
    status: album.status,
    is_locked: album.is_locked,
    download_zip_unlocked: album.download_zip_unlocked,
    storage_policy: album.storage_policy ?? "preview_only",
  };
}

type Settings = ReturnType<typeof readSettings>;

export default function AlbumSettingsDialog({ album, onClose, onSaved, onOpenSharing }: {
  album: Album;
  onClose: () => void;
  onSaved: (album: Album) => void;
  onOpenSharing: () => void;
}) {
  const [initial] = useState(() => readSettings(album));
  const [draft, setDraft] = useState(initial);
  const [pin, setPin] = useState("");
  const [showPin, setShowPin] = useState(false);
  const [discard, setDiscard] = useState<(() => void) | null>(null);
  const [confirmSensitive, setConfirmSensitive] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const changes = (Object.keys(initial) as (keyof Settings)[]).filter((key) => initial[key] !== draft[key]);
  const dirty = changes.length > 0 || (draft.pin_enabled && pin !== "");
  const disablesPin = initial.pin_enabled && !draft.pin_enabled;
  const marksMinor = !initial.is_minor_album && draft.is_minor_album;
  useFocusTrap(dialog);

  useEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const frame = window.requestAnimationFrame(() => {
      if (window.matchMedia("(pointer: fine)").matches) nameInput.current?.focus();
      else dialog.current?.focus();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      document.body.style.overflow = previousOverflow;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  function update<K extends keyof Settings>(key: K, value: Settings[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
    setError(null);
  }

  function exit(action: () => void) {
    if (saving) return;
    if (dirty) setDiscard(() => action);
    else action();
  }
  useEscapeKey(() => exit(onClose), !discard && !confirmSensitive && !saving);

  async function save() {
    setConfirmSensitive(false);
    setSaving(true);
    setError(null);
    const payload: Record<string, unknown> = {};
    for (const key of changes) {
      const value = draft[key];
      if (key === "name") payload.name = draft.name.trim();
      else if (key === "max_selectable_photos") payload[key] = value === "" ? null : Number(value);
      else if (key === "selection_deadline") payload[key] = draft.selection_deadline ? new Date(draft.selection_deadline).toISOString() : null;
      else payload[key] = value;
    }
    if (draft.pin_enabled && pin) payload.pin = pin;

    try {
      const { data } = await api.patch<{ album: Album }>(`/api/albums/${album.id}`, payload);
      onSaved(data.album);
    } catch (failure) {
      setError(getErrorMessage(failure, "Không thể lưu cấu hình album."));
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!dirty || saving) return;
    if (!draft.name.trim()) {
      setError("Nhập tên album trước khi lưu.");
      nameInput.current?.focus();
      return;
    }
    if (draft.pin_enabled && ((pin && !PIN_PATTERN.test(pin)) || (!initial.pin_enabled && !pin))) {
      setError("Nhập mã PIN từ 4 đến 12 chữ số.");
      return;
    }
    if (marksMinor || disablesPin) setConfirmSensitive(true);
    else void save();
  }

  return createPortal(
    <>
      <div
        ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="album-settings-title"
        className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 sm:items-center sm:p-5"
      >
        <form onSubmit={submit} className="flex max-h-[94dvh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl border border-white/15 bg-zinc-950 sm:rounded-2xl">
          <header className="flex shrink-0 items-start justify-between gap-4 border-b border-white/10 px-5 py-4 sm:px-7">
            <div className="min-w-0">
              <h2 id="album-settings-title" className="text-lg font-semibold text-white">Cấu hình album</h2>
              <p className="mt-1 break-words text-sm text-zinc-400">{album.name}</p>
            </div>
            <button type="button" aria-label="Đóng cấu hình" disabled={saving} onClick={() => exit(onClose)}
              className="size-11 shrink-0 rounded-lg border border-white/10 text-xl text-zinc-200 hover:bg-white/10 disabled:opacity-50">×</button>
          </header>

          <div className="min-h-0 overflow-y-auto overscroll-contain">
            <fieldset disabled={saving} className="grid gap-6 px-5 py-5 sm:px-7">
              <section aria-labelledby="album-settings-basics" className="grid gap-3">
                <h3 id="album-settings-basics" className="font-semibold text-white">Thông tin và trạng thái</h3>
                <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                  <label className={field}>Tên album
                    <input ref={nameInput} required maxLength={160} value={draft.name} onChange={(e) => update("name", e.target.value)} className={input} />
                  </label>
                  <label className={field}>Trạng thái lưu trữ
                    <select value={draft.status} onChange={(e) => update("status", e.target.value as Album["status"])} className={input}>
                      <option value="active">Đang hoạt động</option>
                      <option value="archived">Đã lưu trữ</option>
                    </select>
                  </label>
                </div>
              </section>

              <section aria-labelledby="album-settings-client" className="grid gap-3 border-t border-white/10 pt-5">
                <h3 id="album-settings-client" className="font-semibold text-white">Khách truy cập và chọn ảnh</h3>
                <SwitchField label="Yêu cầu mã PIN" checked={draft.pin_enabled} onChange={(value) => update("pin_enabled", value)}
                  description={draft.pin_enabled
                    ? "Áp dụng cho link album thông thường. Link mời riêng sử dụng quyền được đặt khi tạo link."
                    : "Ai có link album thông thường đều có thể truy cập mà không cần mã PIN."} />
                {draft.pin_enabled && (
                  <div className="grid gap-1.5">
                    <label htmlFor="album-settings-pin" className={field}>{initial.pin_enabled ? "Đổi mã PIN" : "Đặt mã PIN"}</label>
                    <div className="flex items-center gap-2">
                      <input id="album-settings-pin" type={showPin ? "text" : "password"} inputMode="numeric" autoComplete="new-password"
                        minLength={4} maxLength={12} required={!initial.pin_enabled} value={pin}
                        onChange={(e) => { setPin(e.target.value.replace(/\D/g, "")); setError(null); }}
                        placeholder={initial.pin_enabled ? "Để trống để giữ mã hiện tại" : "4–12 chữ số"} className={input} />
                      <button type="button" aria-controls="album-settings-pin" aria-pressed={showPin} onClick={() => setShowPin(!showPin)}
                        className="min-h-11 shrink-0 rounded-lg border border-white/10 px-3 text-sm text-zinc-200 hover:bg-white/10">
                        {showPin ? "Ẩn PIN" : "Hiện PIN"}
                      </button>
                    </div>
                    <p className="text-xs text-zinc-400">Đổi mã PIN sẽ yêu cầu khách đang dùng mã cũ xác thực lại.</p>
                  </div>
                )}
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className={field}>Số ảnh được chọn tối đa
                    <input type="number" min={1} step={1} inputMode="numeric" value={draft.max_selectable_photos}
                      onChange={(e) => update("max_selectable_photos", e.target.value)} placeholder="Không giới hạn" className={input} />
                  </label>
                  <label className={field}>Hạn chót chọn ảnh
                    <input type="datetime-local" value={draft.selection_deadline} onChange={(e) => update("selection_deadline", e.target.value)} className={input} />
                  </label>
                </div>
                <SwitchField label="Khóa chọn ảnh" description="Khách vẫn xem được album và không thể đổi lựa chọn."
                  checked={draft.is_locked} onChange={(value) => update("is_locked", value)} />
                <SwitchField label="Mở quyền tải ảnh" description="Khách tải được các loại ảnh đã cấp trong mục Chia sẻ & quyền của khách."
                  checked={draft.download_zip_unlocked} onChange={(value) => update("download_zip_unlocked", value)} />
              </section>

              <section aria-labelledby="album-settings-storage" className="grid gap-3 border-t border-white/10 pt-5">
                <h3 id="album-settings-storage" className="font-semibold text-white">Ảnh tải lên và quyền riêng tư</h3>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className={field}>Chất lượng ảnh xem trước
                    <select value={draft.compression_preset_id} onChange={(e) => update("compression_preset_id", Number(e.target.value))} className={input}>
                      {COMPRESSION_PRESETS.map(({ id }) => <option key={id} value={id}>{getPresetLabel(id)}</option>)}
                    </select>
                  </label>
                  <label className={field}>Lưu trên Google Drive
                    <select value={draft.storage_policy} onChange={(e) => update("storage_policy", e.target.value as StoragePolicy)} className={input}>
                      {STORAGE_POLICIES.map((policy) => <option key={policy.id} value={policy.id}>{policy.label}</option>)}
                    </select>
                  </label>
                </div>
                <p className="text-xs text-zinc-400">{STORAGE_POLICIES.find(({ id }) => id === draft.storage_policy)?.description} Chất lượng và chính sách lưu áp dụng cho ảnh tải lên sau khi lưu.</p>
                <SwitchField label="Hiện watermark trên ảnh khách xem" description="Hiện tên và số điện thoại của khách trên ảnh xem trước."
                  checked={draft.watermark_enabled} onChange={(value) => update("watermark_enabled", value)} />
                <SwitchField tone="warning" label="Album có người dưới 18 tuổi"
                  description="Tắt tìm ảnh bằng khuôn mặt trong album và xóa dữ liệu khuôn mặt đã trích xuất khi lưu."
                  checked={draft.is_minor_album} onChange={(value) => update("is_minor_album", value)} />
              </section>
            </fieldset>
          </div>

          <footer className="shrink-0 border-t border-white/10 bg-zinc-950 px-5 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-7">
            {error && <p role="alert" className="mb-3 rounded-md bg-rose-950/50 px-3 py-2 text-sm text-rose-200">{error}</p>}
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" disabled={saving} onClick={() => exit(onOpenSharing)}
                className="min-h-11 rounded-lg px-2 text-left text-sm text-indigo-300 hover:bg-indigo-500/10 disabled:opacity-50">Chia sẻ & quyền của khách</button>
              <div className="ml-auto flex gap-2">
                <button type="button" disabled={saving} onClick={() => exit(onClose)}
                  className="min-h-11 rounded-lg border border-white/10 px-3 text-sm text-zinc-200 hover:bg-white/10 disabled:opacity-50">Hủy</button>
                <button type="submit" disabled={!dirty || saving}
                  className="min-h-11 rounded-lg bg-indigo-600 px-3 text-sm font-semibold text-white hover:bg-indigo-500 disabled:bg-zinc-800 disabled:text-zinc-400">
                  {saving ? "Đang lưu…" : "Lưu thay đổi"}
                </button>
              </div>
            </div>
          </footer>
        </form>
      </div>
      <ActionSheet open={discard !== null} title="Bỏ thay đổi chưa lưu?"
        message="Các thay đổi trong cửa sổ này sẽ mất." cancelLabel="Tiếp tục chỉnh sửa"
        onClose={() => setDiscard(null)}
        actions={[{ label: "Bỏ thay đổi", tone: "destructive", onSelect: () => discard?.() }]} />
      <ActionSheet open={confirmSensitive}
        title={marksMinor ? "Tắt tìm ảnh bằng khuôn mặt?" : "Tắt mã PIN cho album?"}
        cancelLabel="Quay lại cấu hình"
        message={
          <>
            {marksMinor && <p>Khi lưu, dữ liệu khuôn mặt đã trích xuất trong album này sẽ bị xóa vĩnh viễn.</p>}
            {disablesPin && <p>Ai có link album thông thường sẽ truy cập được mà không cần mã PIN.</p>}
          </>
        }
        onClose={() => setConfirmSensitive(false)}
        actions={[{ label: marksMinor ? "Lưu và xóa dữ liệu khuôn mặt" : "Lưu và tắt mã PIN", tone: "destructive", onSelect: () => void save() }]} />
    </>,
    document.body
  );
}
