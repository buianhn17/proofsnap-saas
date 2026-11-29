// Sprint 4 — Cài đặt › Thương hiệu: tên studio, màu nhấn, logo, website, SĐT, lời chào chung,
// ẩn chữ "LensProof" trên Client Portal. Có xem trước nút/logo như khách sẽ thấy.
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { getErrorMessage } from "../lib/errors";

interface Branding {
  brand_name: string | null;
  accent_color: string | null;
  website: string | null;
  contact_phone: string | null;
  welcome_message: string | null;
  hide_platform: boolean;
  has_logo: boolean;
  updated_at: string | null;
  display_name: string | null;
}

const inputClass =
  "w-full rounded-lg border border-white/10 bg-zinc-950 px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus-visible:border-indigo-500 focus-visible:outline-none";
const DEFAULT_ACCENT = "#6366f1";
const LOGO_MAX_BYTES = 2 * 1024 * 1024;

export default function BrandingSettings() {
  const id = useId();
  const [branding, setBranding] = useState<Branding | null>(null);
  const [form, setForm] = useState({ brandName: "", accent: DEFAULT_ACCENT, website: "", phone: "", welcome: "", hide: false });
  const [logoPreview, setLogoPreview] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  function apply(data: Branding) {
    setBranding(data);
    setForm({
      brandName: data.brand_name ?? "",
      accent: data.accent_color ?? DEFAULT_ACCENT,
      website: data.website ?? "",
      phone: data.contact_phone ?? "",
      welcome: data.welcome_message ?? "",
      hide: data.hide_platform,
    });
  }

  useEffect(() => {
    let cancelled = false;
    api
      .get<{ branding: Branding }>("/api/branding")
      .then(({ data }) => !cancelled && apply(data.branding))
      .catch((err) => !cancelled && setMessage({ tone: "error", text: getErrorMessage(err, "Không tải được thương hiệu") }));
    return () => {
      cancelled = true;
    };
  }, []);

  // Logo hiện tại: lấy qua endpoint công khai cần albumId — ở đây chỉ hiện ảnh vừa chọn.
  useEffect(
    () => () => {
      if (logoPreview) URL.revokeObjectURL(logoPreview);
    },
    [logoPreview]
  );

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const { data } = await api.put<{ branding: Branding }>("/api/branding", {
        brand_name: form.brandName,
        accent_color: form.accent.toLowerCase() === DEFAULT_ACCENT ? null : form.accent,
        website: form.website,
        contact_phone: form.phone,
        welcome_message: form.welcome,
        hide_platform: form.hide,
      });
      apply(data.branding);
      setMessage({ tone: "ok", text: "Đã lưu thương hiệu — khách thấy ngay ở lần mở album tiếp theo." });
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không lưu được thương hiệu") });
    } finally {
      setSaving(false);
    }
  }

  async function uploadLogo(file: File | undefined) {
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      setMessage({ tone: "error", text: "Logo phải là ảnh PNG, JPG hoặc WebP" });
      return;
    }
    if (file.size > LOGO_MAX_BYTES) {
      setMessage({ tone: "error", text: "Logo tối đa 2 MB" });
      return;
    }
    try {
      const { data } = await api.put<{ branding: Branding }>("/api/branding/logo", file, {
        headers: { "Content-Type": file.type },
      });
      apply(data.branding);
      setLogoPreview(URL.createObjectURL(file));
      setMessage({ tone: "ok", text: "Đã cập nhật logo." });
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không tải được logo") });
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function removeLogo() {
    try {
      const { data } = await api.delete<{ branding: Branding }>("/api/branding/logo");
      apply(data.branding);
      setLogoPreview(null);
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không xoá được logo") });
    }
  }

  if (!branding) {
    return message ? <p className="px-4 py-3 text-sm text-rose-300">{message.text}</p> : null;
  }

  const previewName = form.brandName || branding.display_name || "Studio của bạn";
  return (
    <form onSubmit={save} className="space-y-4 p-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm text-zinc-300">
          Tên studio
          <input
            value={form.brandName}
            maxLength={80}
            onChange={(e) => setForm((f) => ({ ...f, brandName: e.target.value }))}
            placeholder={branding.display_name ?? "VD: Mây Studio"}
            className={`${inputClass} mt-1`}
          />
        </label>
        <label className="text-sm text-zinc-300">
          Màu nhấn
          <span className="mt-1 flex items-center gap-2">
            <input
              type="color"
              value={form.accent}
              onChange={(e) => setForm((f) => ({ ...f, accent: e.target.value }))}
              className="h-9 w-12 cursor-pointer rounded border border-white/10 bg-zinc-950"
              aria-label="Chọn màu nhấn"
            />
            <input
              value={form.accent}
              onChange={(e) => setForm((f) => ({ ...f, accent: e.target.value }))}
              pattern="#[0-9a-fA-F]{6}"
              className={`${inputClass} font-mono`}
              aria-label="Mã màu nhấn"
            />
          </span>
        </label>
        <label className="text-sm text-zinc-300">
          Website
          <input
            type="url"
            value={form.website}
            onChange={(e) => setForm((f) => ({ ...f, website: e.target.value }))}
            placeholder="https://…"
            className={`${inputClass} mt-1`}
          />
        </label>
        <label className="text-sm text-zinc-300">
          SĐT liên hệ
          <input
            type="tel"
            value={form.phone}
            onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
            className={`${inputClass} mt-1`}
          />
        </label>
      </div>
      <label className="block text-sm text-zinc-300">
        Lời chào chung (album có lời chào riêng sẽ dùng lời chào riêng)
        <textarea
          value={form.welcome}
          maxLength={1000}
          rows={3}
          onChange={(e) => setForm((f) => ({ ...f, welcome: e.target.value }))}
          className={`${inputClass} mt-1`}
        />
      </label>

      <div className="flex flex-wrap items-center gap-3">
        <input
          ref={fileRef}
          id={`${id}-logo`}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="sr-only"
          onChange={(e) => void uploadLogo(e.target.files?.[0])}
        />
        <label htmlFor={`${id}-logo`} className="cursor-pointer rounded-lg border border-white/10 px-3 py-1.5 text-sm text-zinc-100 hover:bg-white/10">
          {branding.has_logo ? "Đổi logo" : "Tải logo lên"}
        </label>
        {branding.has_logo && (
          <button type="button" onClick={removeLogo} className="text-sm text-zinc-500 hover:text-rose-300">
            Xoá logo
          </button>
        )}
        <span className="text-xs text-zinc-500">PNG/JPG/WebP ≤ 2 MB, tự thu về 512px.</span>
      </div>

      <label className="flex items-center gap-2 text-sm text-zinc-300">
        <input type="checkbox" checked={form.hide} onChange={(e) => setForm((f) => ({ ...f, hide: e.target.checked }))} />
        Ẩn dòng "Album được chia sẻ qua LensProof" trên trang của khách
      </label>

      {/* Xem trước */}
      <div
        style={{ ["--brand" as string]: form.accent } as React.CSSProperties}
        className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#090a0f] p-3"
        aria-label="Xem trước"
      >
        <span className="flex items-center gap-2">
          {logoPreview && <img src={logoPreview} alt="" width={32} height={32} className="size-8 rounded-lg object-contain" />}
          <span className="font-bold text-white">{previewName}</span>
        </span>
        <span className="rounded-lg bg-[var(--brand)] px-3 py-1.5 text-sm font-semibold text-white">Gửi lựa chọn</span>
      </div>

      {message && (
        <p
          role={message.tone === "error" ? "alert" : "status"}
          className={`rounded-lg px-3 py-2 text-sm ${message.tone === "error" ? "bg-rose-950/50 text-rose-300" : "bg-emerald-950/50 text-emerald-300"}`}
        >
          {message.text}
        </p>
      )}
      <button type="submit" disabled={saving} className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50">
        {saving ? "Đang lưu…" : "Lưu thương hiệu"}
      </button>
    </form>
  );
}
