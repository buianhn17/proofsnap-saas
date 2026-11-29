// Sprint 4 — link mời cá nhân (/i/:token): khách vào thẳng album, không cần PIN. Link gắn sẵn
// tên/SĐT thì chỉ cần bấm "Vào album"; không thì khách nhập tên + SĐT (in lên watermark).
import { useEffect, useId, useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { isAxiosError } from "axios";
import { api } from "../../lib/api";
import { getErrorMessage } from "../../lib/errors";
import { brandingLogoSrc, brandStyle, type AlbumBranding } from "../../lib/clientAccess";

interface InviteInfo {
  album: { id: string; name: string; is_locked: boolean };
  invite: { label: string; client_name: string | null; needs_identity: boolean };
  branding: AlbumBranding | null;
}

const inputClass =
  "mt-1.5 w-full rounded-xl border border-white/10 bg-zinc-950/70 px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-600 focus-visible:border-indigo-500 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-indigo-500";

export default function InviteAcceptPage() {
  const { token } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const id = useId();
  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    api
      .get<InviteInfo>(`/api/public/invites/${encodeURIComponent(token)}`)
      .then(({ data }) => !cancelled && setInfo(data))
      .catch((err) => {
        if (cancelled) return;
        const message = isAxiosError(err) ? err.response?.data?.message : null;
        setLoadError(message ?? "Không mở được link mời. Kiểm tra lại đường link.");
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!token || !info) return;
    setError(null);
    setIsSubmitting(true);
    try {
      const { data } = await api.post<{ album_id: string }>(
        `/api/public/invites/${encodeURIComponent(token)}/accept`,
        info.invite.needs_identity ? { name, phone } : {}
      );
      navigate(`/a/${data.album_id}/gallery`, { replace: true });
    } catch (err) {
      setError(getErrorMessage(err, "Không vào được album, vui lòng thử lại."));
    } finally {
      setIsSubmitting(false);
    }
  }

  if (loadError) {
    return (
      <div className="flex min-h-[calc(100dvh-10rem)] items-center justify-center">
        <div role="alert" className="w-full max-w-sm rounded-3xl border border-rose-500/20 bg-rose-950/40 p-7 text-center">
          <p className="text-base font-semibold text-rose-100">Link mời không dùng được</p>
          <p className="mt-2 text-sm text-rose-200/80">{loadError}</p>
        </div>
      </div>
    );
  }

  if (!info) {
    return (
      <div className="flex min-h-[calc(100dvh-10rem)] items-center justify-center text-sm text-zinc-400" aria-busy="true">
        Đang mở link mời…
      </div>
    );
  }

  const logo = brandingLogoSrc(info.branding);
  return (
    <div style={brandStyle(info.branding)} className="flex min-h-[calc(100dvh-10rem)] items-center justify-center">
      <div className="w-full max-w-sm rounded-3xl border border-white/10 bg-zinc-900/60 p-7 shadow-2xl shadow-black/60 backdrop-blur-xl sm:p-8">
        {logo && <img src={logo} alt="" width={56} height={56} className="mb-4 size-14 rounded-2xl object-contain" />}
        {info.branding?.brand_name && <p className="text-sm font-medium text-zinc-400">{info.branding.brand_name}</p>}
        <h1 className="mt-1 text-balance text-xl font-bold tracking-tight text-white">{info.album.name}</h1>
        <p className="mt-1 text-sm text-zinc-400">
          {info.invite.client_name ? `Xin chào ${info.invite.client_name}! ` : ""}Bạn được mời xem album này.
        </p>
        {info.branding?.welcome_message && (
          <p className="mt-3 whitespace-pre-line rounded-xl border border-white/10 bg-zinc-950/60 px-3.5 py-2.5 text-sm text-zinc-300">
            {info.branding.welcome_message}
          </p>
        )}
        {info.album.is_locked && (
          <p className="mt-3 rounded-xl border border-amber-500/30 bg-amber-950/50 px-3.5 py-2.5 text-sm text-amber-200">
            Album đã khoá chọn ảnh — bạn vẫn xem được ảnh.
          </p>
        )}

        <form onSubmit={handleSubmit} className="mt-6 space-y-4" noValidate>
          {info.invite.needs_identity && (
            <>
              <div>
                <label htmlFor={`${id}-name`} className="block text-sm font-medium text-zinc-300">
                  Họ tên
                </label>
                <input
                  id={`${id}-name`}
                  type="text"
                  autoComplete="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="VD: Nguyễn Văn A…"
                  className={inputClass}
                />
              </div>
              <div>
                <label htmlFor={`${id}-phone`} className="block text-sm font-medium text-zinc-300">
                  Số điện thoại
                </label>
                <input
                  id={`${id}-phone`}
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="VD: 0901 234 567…"
                  className={inputClass}
                />
              </div>
            </>
          )}
          <div aria-live="polite">
            {error && (
              <p className="rounded-xl border border-rose-500/20 bg-rose-950/50 px-3.5 py-2.5 text-sm text-rose-300">{error}</p>
            )}
          </div>
          <button
            type="submit"
            disabled={isSubmitting}
            className="flex w-full items-center justify-center rounded-xl bg-[var(--brand,#6366f1)] px-4 py-2.5 text-sm font-semibold text-white shadow-lg transition hover:brightness-110 active:scale-[0.98] disabled:opacity-60"
          >
            {isSubmitting ? "Đang vào album…" : "Vào album"}
          </button>
        </form>
      </div>
    </div>
  );
}
