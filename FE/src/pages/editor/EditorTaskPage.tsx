// Sprint 5 — cổng làm việc của editor hậu kỳ (/e/:token): không cần tài khoản. Xem hướng dẫn,
// tải file gốc (từng ảnh hoặc ZIP), nộp bản sửa (tự ghép với ảnh gốc), xem nhận xét của khách,
// báo "đã xong" để nhiếp ảnh gia duyệt.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { isAxiosError } from "axios";
import { api } from "../../lib/api";
import { getErrorMessage } from "../../lib/errors";
import EditMatchUploader, { type UploaderPhoto } from "../../components/post/EditMatchUploader";

const API = import.meta.env.VITE_API_BASE_URL ?? "";

interface TaskPhoto {
  id: string;
  original_base_filename: string;
  download_base_filename: string;
  original_filename: string | null;
  raw_filename: string | null;
  exif_captured_at: string | null;
  has_jpg: boolean;
  has_raw: boolean;
  version_id: string | null;
  version_number: number | null;
  review_status: "pending" | "approved" | "changes_requested" | null;
  last_review_decision: string | null;
  last_review_comment: string | null;
}

interface TaskInfo {
  task: { id: string; title: string; assignee_name: string; instructions: string | null; due_at: string | null; status: string };
  album: { id: string; name: string };
  photos: TaskPhoto[];
}

const REVIEW_TEXT = {
  pending: { text: "Chờ khách duyệt", tone: "text-zinc-300" },
  approved: { text: "Khách đã duyệt", tone: "text-emerald-300" },
  changes_requested: { text: "Khách yêu cầu sửa", tone: "text-amber-300" },
} as const;

export default function EditorTaskPage() {
  const { token } = useParams<{ token: string }>();
  const [info, setInfo] = useState<TaskInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [filter, setFilter] = useState<"all" | "todo" | "changes">("all");
  const base = `/api/public/edit-tasks/${encodeURIComponent(token ?? "")}`;

  const load = useCallback(async () => {
    const { data } = await api.get<TaskInfo>(base);
    setInfo(data);
  }, [base]);

  useEffect(() => {
    let cancelled = false;
    api
      .get<TaskInfo>(base)
      .then(({ data }) => !cancelled && setInfo(data))
      .catch((err) => {
        if (cancelled) return;
        setError(isAxiosError(err) ? err.response?.data?.message ?? "Không mở được công việc" : "Không mở được công việc");
      });
    return () => {
      cancelled = true;
    };
  }, [base]);

  const uploaderPhotos = useMemo<UploaderPhoto[]>(
    () =>
      (info?.photos ?? []).map((photo) => ({
        id: photo.id,
        original_base_filename: photo.original_base_filename,
        stored_base_filename: photo.download_base_filename,
        exif_captured_at: photo.exif_captured_at,
        label: photo.download_base_filename,
      })),
    [info]
  );

  async function submit() {
    if (!window.confirm("Báo nhiếp ảnh gia là bạn đã nộp xong? Bạn vẫn nộp thêm được cho tới khi công việc được đánh dấu hoàn thành.")) return;
    setSubmitting(true);
    try {
      await api.post(`${base}/submit`);
      await load();
    } catch (err) {
      setError(getErrorMessage(err, "Không gửi được"));
    } finally {
      setSubmitting(false);
    }
  }

  if (error) {
    return (
      <div role="alert" className="mx-auto mt-16 max-w-md rounded-2xl border border-rose-500/20 bg-rose-950/40 p-6 text-center text-rose-200">
        {error}
      </div>
    );
  }
  if (!info) return <p className="p-8 text-center text-sm text-zinc-400">Đang mở công việc…</p>;

  const { task, photos } = info;
  const readOnly = task.status === "done";
  const submittedCount = photos.filter((p) => p.version_id).length;
  const changesCount = photos.filter((p) => p.review_status === "changes_requested").length;
  const visible = photos.filter((p) =>
    filter === "todo" ? !p.version_id : filter === "changes" ? p.review_status === "changes_requested" : true
  );
  const anyJpg = photos.some((p) => p.has_jpg);
  const anyRaw = photos.some((p) => p.has_raw);

  return (
    <div className="space-y-5">
      <header>
        <p className="text-sm text-zinc-400">{info.album.name}</p>
        <h1 className="text-2xl font-bold tracking-tight text-white">{task.title}</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Giao cho {task.assignee_name}
          {task.due_at ? ` · hạn ${new Date(task.due_at).toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "short" })}` : ""} ·{" "}
          {submittedCount}/{photos.length} ảnh đã nộp
          {changesCount > 0 && <span className="text-amber-300"> · {changesCount} ảnh khách yêu cầu sửa</span>}
        </p>
        {task.instructions && (
          <p className="mt-3 whitespace-pre-line rounded-xl border border-white/10 bg-zinc-900/60 p-3 text-sm text-zinc-200">{task.instructions}</p>
        )}
        {readOnly && (
          <p className="mt-3 rounded-xl border border-emerald-500/30 bg-emerald-950/40 p-3 text-sm text-emerald-200">
            Công việc đã hoàn thành — chỉ xem.
          </p>
        )}
      </header>

      <section className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-zinc-300">Tải file gốc:</span>
        <a href={`${API}${base}/sources.zip?kind=preview`} className="rounded-lg border border-white/10 px-3 py-1.5 text-sm text-zinc-100 hover:bg-white/10">
          JPG xem (.zip)
        </a>
        {anyJpg && (
          <a href={`${API}${base}/sources.zip?kind=jpg`} className="rounded-lg border border-white/10 px-3 py-1.5 text-sm text-zinc-100 hover:bg-white/10">
            JPG gốc (.zip)
          </a>
        )}
        {anyRaw && (
          <a href={`${API}${base}/sources.zip?kind=raw`} className="rounded-lg border border-white/10 px-3 py-1.5 text-sm text-zinc-100 hover:bg-white/10">
            RAW (.zip)
          </a>
        )}
      </section>

      {!readOnly && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-white">Nộp bản chỉnh sửa</h2>
          <EditMatchUploader photos={uploaderPhotos} uploadUrl={(photoId) => `${base}/photos/${photoId}/versions`} onUploaded={() => void load()} />
          <button
            type="button"
            onClick={() => void submit()}
            disabled={submitting || submittedCount === 0 || task.status === "review"}
            className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            {task.status === "review" ? "Đã báo xong — chờ duyệt" : submitting ? "Đang gửi…" : "Báo đã xong"}
          </button>
        </section>
      )}

      <section>
        <div className="flex items-center gap-2">
          {(
            [
              ["all", `Tất cả (${photos.length})`],
              ["todo", `Chưa nộp (${photos.length - submittedCount})`],
              ["changes", `Cần sửa (${changesCount})`],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setFilter(value)}
              className={`rounded-full border px-3 py-1 text-xs ${filter === value ? "border-white bg-white text-zinc-950" : "border-white/10 text-zinc-300"}`}
            >
              {label}
            </button>
          ))}
        </div>
        <ul className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {visible.map((photo) => (
            <li key={photo.id} className="overflow-hidden rounded-lg border border-white/10 bg-zinc-900">
              <img
                src={
                  photo.version_id
                    ? `${API}${base}/photos/${photo.id}/versions/${photo.version_id}/view?size=thumb`
                    : `${API}${base}/photos/${photo.id}/source?kind=preview`
                }
                alt=""
                loading="lazy"
                width={240}
                height={240}
                className="aspect-square w-full object-cover"
              />
              <div className="space-y-1 p-2 text-xs">
                <p className="truncate font-medium text-zinc-100">{photo.download_base_filename}</p>
                {photo.review_status ? (
                  <p className={REVIEW_TEXT[photo.review_status].tone}>
                    v{photo.version_number} · {REVIEW_TEXT[photo.review_status].text}
                  </p>
                ) : (
                  <p className="text-zinc-500">Chưa nộp</p>
                )}
                {photo.last_review_decision === "changes_requested" && photo.last_review_comment && (
                  <p className="rounded bg-amber-950/50 p-1.5 text-amber-200">“{photo.last_review_comment}”</p>
                )}
                <p className="flex gap-2">
                  <a href={`${API}${base}/photos/${photo.id}/source?kind=preview`} className="text-indigo-300 hover:underline">JPG xem</a>
                  {photo.has_jpg && <a href={`${API}${base}/photos/${photo.id}/source?kind=jpg`} className="text-indigo-300 hover:underline">JPG gốc</a>}
                  {photo.has_raw && <a href={`${API}${base}/photos/${photo.id}/source?kind=raw`} className="text-indigo-300 hover:underline">RAW</a>}
                </p>
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
