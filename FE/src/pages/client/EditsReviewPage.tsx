// Sprint 5 — khách xem bản chỉnh sửa (Trước / Sau) và duyệt hoặc yêu cầu sửa tiếp.
import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { getErrorMessage } from "../../lib/errors";
import { useClientAlbum } from "../../contexts/clientAlbum";
import BeforeAfterSlider from "../../components/post/BeforeAfterSlider";
import { useClientDialog } from "../../lib/useClientDialog";

const API = import.meta.env.VITE_API_BASE_URL ?? "";

interface Edit {
  photo_id: string;
  photo_name: string;
  version_id: string;
  version_number: number;
  review_status: "pending" | "approved" | "changes_requested";
  is_final: boolean;
  note: string | null;
  created_at: string;
  reviews: { decision: "approved" | "changes_requested"; comment: string | null; created_at: string; client_name: string }[];
}

const STATUS = {
  pending: { text: "Chờ bạn duyệt", tone: "bg-indigo-500 text-white" },
  approved: { text: "Đã duyệt", tone: "bg-emerald-600 text-white" },
  changes_requested: { text: "Đang sửa lại", tone: "bg-amber-500 text-amber-950" },
} as const;

type Filter = "all" | "pending" | "approved";

export default function EditsReviewPage() {
  const { album, access, error: albumError } = useClientAlbum();
  const canReview = access.permissions.can_select || access.permissions.can_comment;
  const [edits, setEdits] = useState<Edit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [openId, setOpenId] = useState<string | null>(null);
  const albumId = album?.id;

  const [refresh, setRefresh] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!albumId) return;
    const controller = new AbortController();
    api.get<{ edits: Edit[] }>(`/api/public/albums/${albumId}/edits`, { signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        setEdits(data.edits);
        setError(null);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(getErrorMessage(err, "Không tải được bản chỉnh sửa"));
      });
    return () => controller.abort();
  }, [albumId, refresh]);

  useEffect(() => {
    const refreshVisible = () => {
      if (document.visibilityState === "visible") setRefresh((value) => value + 1);
    };
    document.addEventListener("visibilitychange", refreshVisible);
    return () => document.removeEventListener("visibilitychange", refreshVisible);
  }, []);

  if (albumError || (error && !edits)) return <p role="alert" className="rounded-xl bg-rose-950/50 p-4 text-sm text-rose-200">{albumError || error}</p>;
  if (!album || !edits) return <p role="status" className="text-sm text-zinc-400">Đang tải…</p>;

  const pending = edits.filter((e) => e.review_status === "pending").length;
  const visible = edits.filter((e) => (filter === "all" ? true : filter === "pending" ? e.review_status === "pending" : e.review_status === "approved"));
  const index = visible.findIndex((e) => e.version_id === openId);
  const open = index >= 0 ? visible[index] : null;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-[28px] font-bold leading-tight tracking-tight text-white sm:text-3xl">Bản chỉnh sửa</h1>
        <button type="button" className="min-h-11 rounded-lg border border-white/15 px-3 text-sm text-zinc-100 hover:bg-white/10"
          onClick={() => setRefresh((value) => value + 1)}>Làm mới bản chỉnh sửa</button>
      </div>
      <p className="mt-1 text-sm text-zinc-400">
        {edits.length} ảnh đã được hậu kỳ{pending > 0 ? ` · ${pending} ảnh chờ bạn duyệt` : ""}. Kéo thanh giữa ảnh để so trước / sau.
      </p>

      {error && <p role="alert" className="mt-3 text-sm text-rose-300">{error}</p>}

      {edits.length === 0 ? (
        <p className="mt-6 rounded-2xl border border-dashed border-white/10 px-6 py-14 text-center text-sm text-zinc-400">
          Nhiếp ảnh gia chưa gửi bản chỉnh sửa nào. Bạn sẽ thấy ảnh ở đây khi có.
        </p>
      ) : (
        <>
          <div className="mt-4 flex gap-2">
            {(
              [
                ["all", "Tất cả"],
                ["pending", `Chờ duyệt (${pending})`],
                ["approved", "Đã duyệt"],
              ] as [Filter, string][]
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setFilter(value)}
                className={`h-10 rounded-[10px] px-3 text-sm font-medium ${filter === value ? "bg-white text-zinc-950" : "bg-white/[0.08] text-zinc-100"}`}
              >
                {label}
              </button>
            ))}
          </div>
          <ul className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
            {visible.map((edit) => (
              <li key={edit.version_id}>
                <button
                  type="button"
                  onClick={(event) => {
                    event.currentTarget.focus({ preventScroll: true });
                    setOpenId(edit.version_id);
                  }}
                  className="relative block w-full overflow-hidden rounded-lg border border-white/10 bg-zinc-900 text-left"
                >
                  <img
                    src={`${API}/api/public/albums/${album.id}/photos/${edit.photo_id}/versions/${edit.version_id}/view?size=thumb`}
                    alt=""
                    loading="lazy"
                    width={320}
                    height={320}
                    className="aspect-square w-full object-cover"
                  />
                  <span className={`absolute left-2 top-2 rounded px-1.5 py-0.5 text-[11px] font-semibold ${STATUS[edit.review_status].tone}`}>
                    {edit.is_final ? "Bản hoàn thiện" : STATUS[edit.review_status].text}
                  </span>
                  <span className="block truncate px-2 py-1.5 text-xs text-zinc-200">{edit.photo_name}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {open && (
        <ReviewDialog
          albumId={album.id}
          edit={open}
          canReview={canReview}
          canGoBack={index > 0}
          canGoForward={index < visible.length - 1}
          comment={drafts[open.version_id] ?? ""}
          onCommentChange={(value) => setDrafts((previous) => ({ ...previous, [open.version_id]: value }))}
          position={`${index + 1} / ${visible.length}`}
          onNavigate={(direction) => {
            const next = visible[index + direction];
            if (next) setOpenId(next.version_id);
          }}
          onClose={() => setOpenId(null)}
          onReviewed={(versionId) => {
            setDrafts((previous) => {
              const next = { ...previous };
              delete next[versionId];
              return next;
            });
            setRefresh((value) => value + 1);
          }}
        />
      )}
    </div>
  );
}

function ReviewDialog({
  albumId,
  edit,
  canReview,
  position,
  canGoBack,
  canGoForward,
  comment,
  onCommentChange,
  onNavigate,
  onClose,
  onReviewed,
}: {
  albumId: string;
  edit: Edit;
  canReview: boolean;
  position: string;
  canGoBack: boolean;
  canGoForward: boolean;
  comment: string;
  onCommentChange: (value: string) => void;
  onNavigate: (direction: -1 | 1) => void;
  onClose: () => void;
  onReviewed: (versionId: string) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  useClientDialog(dialogRef, closeRef, () => { if (!busy) onClose(); });
  const [message, setMessage] = useState<{ versionId: string; tone: "ok" | "error"; text: string } | null>(null);

  async function review(decision: "approved" | "changes_requested") {
    if (busy) return;
    if (decision === "changes_requested" && !comment.trim()) {
      setMessage({ versionId: edit.version_id, tone: "error", text: "Hãy ghi rõ cần chỉnh thêm điều gì." });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await api.post(`/api/public/albums/${albumId}/versions/${edit.version_id}/review`, {
        decision,
        comment: comment.trim() || undefined,
      });
      setMessage({ versionId: edit.version_id, tone: "ok", text: decision === "approved" ? "Đã duyệt bản chỉnh sửa." : "Đã gửi yêu cầu sửa cho nhiếp ảnh gia." });
      onReviewed(edit.version_id);
    } catch (err) {
      setMessage({ versionId: edit.version_id, tone: "error", text: getErrorMessage(err, "Không gửi được, vui lòng thử lại") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={`Bản chỉnh sửa ${edit.photo_name}`} className="fixed inset-0 z-[100] flex flex-col bg-[#090a0f] p-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:p-5">
      <div className="flex items-center justify-between gap-2">
        <button ref={closeRef} type="button" aria-disabled={busy} onClick={() => { if (!busy) onClose(); }} className="h-11 rounded-lg px-3 text-sm text-zinc-300 hover:bg-white/10">
          ← Đóng
        </button>
        <span aria-live="polite" className="truncate text-sm text-zinc-300">
          {edit.photo_name} · v{edit.version_number} · {position}
        </span>
        <span className="flex gap-1">
          <button type="button" aria-disabled={busy || !canGoBack} onClick={() => { if (!busy && canGoBack) onNavigate(-1); }} aria-label="Ảnh trước" className="size-11 rounded-lg text-zinc-300 hover:bg-white/10 aria-disabled:opacity-30">‹</button>
          <button type="button" aria-disabled={busy || !canGoForward} onClick={() => { if (!busy && canGoForward) onNavigate(1); }} aria-label="Ảnh sau" className="size-11 rounded-lg text-zinc-300 hover:bg-white/10 aria-disabled:opacity-30">›</button>
        </span>
      </div>
      <BeforeAfterSlider
        key={edit.version_id}
        className="mt-2 min-h-0 flex-1"
        beforeSrc={`${API}/api/public/albums/${albumId}/photos/${edit.photo_id}/view?size=preview`}
        afterSrc={`${API}/api/public/albums/${albumId}/photos/${edit.photo_id}/versions/${edit.version_id}/view?size=preview`}
        beforeLabel="Ảnh gốc"
        afterLabel="Đã chỉnh sửa"
      />
      <div className="mx-auto mt-3 w-full max-w-2xl space-y-2 pb-[env(safe-area-inset-bottom)]">
        {edit.note && <p className="text-sm text-zinc-400">Nhiếp ảnh gia: {edit.note}</p>}
        {edit.reviews.length > 0 && (
          <p className="text-xs text-zinc-500">
            Lần duyệt gần nhất: {edit.reviews[edit.reviews.length - 1].client_name} —{" "}
            {edit.reviews[edit.reviews.length - 1].decision === "approved" ? "đã duyệt" : `yêu cầu sửa: “${edit.reviews[edit.reviews.length - 1].comment}”`}
          </p>
        )}
        {canReview && !edit.is_final && (
          <>
            <label htmlFor="review-comment" className="sr-only">Ghi chú cho nhiếp ảnh gia</label>
            <textarea
              id="review-comment"
              value={comment}
              readOnly={busy}
              onChange={(e) => onCommentChange(e.target.value)}
              rows={2}
              maxLength={2000}
              placeholder="Ghi chú (bắt buộc nếu cần sửa thêm), VD: làm sáng da thêm chút…"
              className="w-full rounded-xl border border-white/10 bg-zinc-900 px-3 py-2 text-sm text-white placeholder:text-zinc-600"
            />
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void review("approved")}
                className="h-11 flex-1 rounded-xl bg-emerald-600 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                Duyệt bản này
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void review("changes_requested")}
                className="h-11 flex-1 rounded-xl border border-amber-400/40 text-sm font-semibold text-amber-200 hover:bg-amber-950/40 disabled:opacity-50"
              >
                Yêu cầu sửa thêm
              </button>
            </div>
          </>
        )}
        {message?.versionId === edit.version_id && (
          <p role={message.tone === "error" ? "alert" : "status"} className={`text-sm ${message.tone === "error" ? "text-rose-300" : "text-emerald-300"}`}>
            {message.text}
          </p>
        )}
      </div>
    </div>
  );
}
