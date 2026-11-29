// Sprint 5 — Hậu kỳ của 1 album: phiên bản ảnh (nộp bản sửa, Before/After, lịch sử duyệt của
// khách), giao việc cho editor, bàn giao ảnh hoàn thiện + lịch sử tải.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../../lib/api";
import { getErrorMessage } from "../../lib/errors";
import type { Album, Photo } from "../../lib/types";
import { formatBytes } from "../../lib/storagePolicy";
import EditMatchUploader, { type UploaderPhoto } from "../../components/post/EditMatchUploader";
import BeforeAfterSlider from "../../components/post/BeforeAfterSlider";
import { useEscapeKey } from "../../lib/useEscapeKey";
import { useFocusTrap } from "../../lib/useFocusTrap";
import { useNow } from "../../lib/useNow";

const API = import.meta.env.VITE_API_BASE_URL ?? "";

type ReviewStatus = "pending" | "approved" | "changes_requested";

interface Version {
  id: string;
  photo_id: string;
  version_number: number;
  filename: string;
  size_bytes: number | string | null;
  width: number | null;
  height: number | null;
  note: string | null;
  uploaded_by: "photographer" | "editor";
  uploader_name: string | null;
  match_method: string | null;
  review_status: ReviewStatus;
  is_final: boolean;
  created_at: string;
  last_review_decision: ReviewStatus | null;
  last_review_comment: string | null;
  last_reviewer_name: string | null;
}

interface Review {
  id: string;
  decision: "approved" | "changes_requested";
  comment: string | null;
  created_at: string;
  client_name: string;
}

type TaskStatus = "todo" | "in_progress" | "review" | "done" | "cancelled";
interface Task {
  id: string;
  title: string;
  assignee_name: string;
  assignee_contact: string | null;
  instructions: string | null;
  due_at: string | null;
  status: TaskStatus;
  photo_count: number;
  submitted_count: number;
  token: string | null;
  created_at: string;
}

interface Delivery {
  id: string;
  title: string;
  note: string | null;
  photo_count: number;
  total_bytes: number | string;
  created_at: string;
  download_count: number;
  last_download_at: string | null;
}

interface DownloadEvent {
  id: string;
  client_name: string | null;
  kind: "zip" | "photo";
  photo_count: number;
  created_at: string;
}

const REVIEW_LABEL: Record<ReviewStatus, { text: string; tone: string }> = {
  pending: { text: "Chờ khách duyệt", tone: "bg-zinc-700 text-zinc-100" },
  approved: { text: "Khách đã duyệt", tone: "bg-emerald-600 text-white" },
  changes_requested: { text: "Khách yêu cầu sửa", tone: "bg-amber-500 text-amber-950" },
};

const TASK_LABEL: Record<TaskStatus, string> = {
  todo: "Chưa bắt đầu",
  in_progress: "Đang làm",
  review: "Chờ duyệt",
  done: "Hoàn thành",
  cancelled: "Đã huỷ",
};

const inputClass =
  "w-full rounded-lg border border-white/10 bg-zinc-950 px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus-visible:border-indigo-500 focus-visible:outline-none [color-scheme:dark]";

function formatDate(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "short" }) : "—";
}

const TABS = ["versions", "tasks", "delivery"] as const;
type Tab = (typeof TABS)[number];

export default function AlbumPostProductionPage() {
  const { albumId } = useParams<{ albumId: string }>();
  const [tab, setTab] = useState<Tab>("versions");
  const tabsId = useId();
  const [album, setAlbum] = useState<Album | null>(null);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [versions, setVersions] = useState<Version[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [downloads, setDownloads] = useState<DownloadEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [openPhotoId, setOpenPhotoId] = useState<string | null>(null);

  const fetchAll = useCallback(
    () =>
      Promise.all([
        api.get<{ album: Album }>(`/api/albums/${albumId}`),
        api.get<{ photos: Photo[] }>(`/api/albums/${albumId}/photos`),
        api.get<{ versions: Version[] }>(`/api/albums/${albumId}/versions`),
        api.get<{ tasks: Task[] }>(`/api/albums/${albumId}/edit-tasks`),
        api.get<{ deliveries: Delivery[]; downloads: DownloadEvent[] }>(`/api/albums/${albumId}/deliveries`),
      ]),
    [albumId]
  );

  const apply = useCallback((results: Awaited<ReturnType<typeof fetchAll>>) => {
    const [a, p, v, t, d] = results;
    setAlbum(a.data.album);
    setPhotos(p.data.photos);
    setVersions(v.data.versions);
    setTasks(t.data.tasks);
    setDeliveries(d.data.deliveries);
    setDownloads(d.data.downloads);
  }, []);

  const reload = useCallback(async () => {
    apply(await fetchAll());
  }, [apply, fetchAll]);

  useEffect(() => {
    if (!albumId) return;
    let cancelled = false;
    fetchAll()
      .then((results) => {
        if (!cancelled) apply(results);
      })
      .catch((err) => {
        if (!cancelled) setError(getErrorMessage(err, "Không tải được dữ liệu hậu kỳ"));
      });
    return () => {
      cancelled = true;
    };
  }, [albumId, apply, fetchAll]);

  const photoName = useCallback(
    (photo: Pick<Photo, "original_base_filename" | "stored_base_filename">) => photo.stored_base_filename ?? photo.original_base_filename,
    []
  );
  const uploaderPhotos = useMemo<UploaderPhoto[]>(
    () => photos.map((photo) => ({ ...photo, label: photoName(photo) })),
    [photos, photoName]
  );
  /** Phiên bản theo ảnh, mới nhất trước. */
  const versionsByPhoto = useMemo(() => {
    const map = new Map<string, Version[]>();
    for (const version of versions) {
      if (!map.has(version.photo_id)) map.set(version.photo_id, []);
      map.get(version.photo_id)!.push(version);
    }
    return map;
  }, [versions]);
  const photosWithVersions = photos.filter((photo) => versionsByPhoto.has(photo.id));
  const latestStatus = (photoId: string) => versionsByPhoto.get(photoId)?.[0]?.review_status;
  const stats = {
    approved: photosWithVersions.filter((p) => latestStatus(p.id) === "approved").length,
    changes: photosWithVersions.filter((p) => latestStatus(p.id) === "changes_requested").length,
    pending: photosWithVersions.filter((p) => latestStatus(p.id) === "pending").length,
  };

  if (error) return <p role="alert" className="rounded-xl bg-rose-950/50 p-4 text-sm text-rose-300">{error}</p>;
  if (!album) return <p className="p-8 text-sm text-zinc-400">Đang tải…</p>;

  return (
    <div className="flex flex-col gap-5">
      <Link to={`/admin/albums/${album.id}`} className="w-fit text-sm text-zinc-400 hover:text-white">
        ← {album.name}
      </Link>
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-white">Hậu kỳ</h1>
        <p className="mt-1 text-sm text-zinc-400">
          {photosWithVersions.length} ảnh có bản chỉnh sửa · {stats.approved} đã duyệt · {stats.changes} cần sửa tiếp ·{" "}
          {stats.pending} chờ khách duyệt
        </p>
      </div>

      <div role="tablist" aria-label="Công việc hậu kỳ" className="flex flex-wrap gap-2">
        {TABS.map((value, index) => {
          const label = {
            versions: "Phiên bản ảnh",
            tasks: `Giao việc (${tasks.length})`,
            delivery: `Bàn giao (${deliveries.length})`,
          }[value];
          return (
            <button
              key={value}
              id={`${tabsId}-${value}`}
              role="tab"
              type="button"
              tabIndex={tab === value ? 0 : -1}
              aria-selected={tab === value}
              aria-controls={`${tabsId}-panel`}
              onClick={() => setTab(value)}
              onKeyDown={(event) => {
                let target: Tab;
                switch (event.key) {
                  case "ArrowRight": target = TABS[(index + 1) % TABS.length]; break;
                  case "ArrowLeft": target = TABS[(index + TABS.length - 1) % TABS.length]; break;
                  case "Home": target = TABS[0]; break;
                  case "End": target = TABS[TABS.length - 1]; break;
                  default: return;
                }
                event.preventDefault();
                setTab(target);
                document.getElementById(`${tabsId}-${target}`)?.focus();
              }}
              className={`min-h-11 rounded-full border px-3 py-1.5 text-sm ${
                tab === value ? "border-white bg-white text-zinc-950" : "border-white/10 text-zinc-300 hover:bg-white/10"
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>

      <div id={`${tabsId}-panel`} role="tabpanel" aria-labelledby={`${tabsId}-${tab}`}>
        {tab === "versions" && (
          <section className="flex flex-col gap-4">
            <EditMatchUploader
              photos={uploaderPhotos}
              uploadUrl={(photoId) => `/api/albums/${album.id}/photos/${photoId}/versions`}
              onUploaded={() => void reload()}
            />
            {photosWithVersions.length === 0 ? (
              <p className="rounded-xl border border-dashed border-white/10 p-8 text-center text-sm text-zinc-400">
                Chưa có bản chỉnh sửa nào. Nộp file ở trên, hoặc giao việc cho editor ở tab "Giao việc".
              </p>
            ) : (
              <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
                {photosWithVersions.map((photo) => {
                  const latest = versionsByPhoto.get(photo.id)![0];
                  const label = REVIEW_LABEL[latest.review_status];
                  return (
                    <li key={photo.id}>
                      <button
                        type="button"
                        onClick={() => setOpenPhotoId(photo.id)}
                        className="group relative block w-full overflow-hidden rounded-lg border border-white/10 bg-zinc-900 text-left"
                      >
                        <img
                          src={`${API}/api/albums/${album.id}/photos/${photo.id}/versions/${latest.id}/view?size=thumb`}
                          alt=""
                          loading="lazy"
                          width={240}
                          height={240}
                          className="aspect-square w-full object-cover"
                        />
                        <span className={`absolute left-1.5 top-1.5 rounded px-1.5 py-0.5 text-[10px] font-semibold ${label.tone}`}>
                          {label.text}
                        </span>
                        {latest.is_final && (
                          <span className="absolute right-1.5 top-1.5 rounded bg-indigo-500 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                            Final
                          </span>
                        )}
                        <span className="block truncate px-2 py-1.5 text-xs text-zinc-200">
                          {photoName(photo)} · v{latest.version_number}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {tab === "tasks" && <TasksTab album={album} tasks={tasks} onChange={() => void reload()} />}

        {tab === "delivery" && (
          <DeliveryTab
            album={album}
            deliveries={deliveries}
            downloads={downloads}
            approvedCount={stats.approved}
            withVersions={photosWithVersions.length}
            onChange={() => void reload()}
          />
        )}
      </div>

      {openPhotoId && (
        <VersionModal
          albumId={album.id}
          photo={photos.find((p) => p.id === openPhotoId)!}
          versions={versionsByPhoto.get(openPhotoId) ?? []}
          onClose={() => setOpenPhotoId(null)}
          onChange={() => void reload()}
        />
      )}
    </div>
  );
}

function VersionModal({
  albumId,
  photo,
  versions,
  onClose,
  onChange,
}: {
  albumId: string;
  photo: Photo;
  versions: Version[];
  onClose: () => void;
  onChange: () => void;
}) {
  useEscapeKey(onClose);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useFocusTrap(dialogRef);
  useEffect(() => {
    const previous = document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  const [versionId, setVersionId] = useState(versions[0]?.id ?? null);
  const [reviews, setReviews] = useState<Review[]>([]);
  const version = versions.find((v) => v.id === versionId) ?? versions[0];

  useEffect(() => {
    if (!version) return;
    let cancelled = false;
    api
      .get<{ reviews: Review[] }>(`/api/albums/${albumId}/versions/${version.id}/reviews`)
      .then(({ data }) => !cancelled && setReviews(data.reviews))
      .catch(() => !cancelled && setReviews([]));
    return () => {
      cancelled = true;
    };
  }, [albumId, version]);

  async function remove() {
    if (!version || !window.confirm(`Xoá phiên bản v${version.version_number}? File trên Drive cũng bị xoá.`)) return;
    await api.delete(`/api/albums/${albumId}/versions/${version.id}`);
    onChange();
    onClose();
  }

  if (!version) return null;
  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="So sánh trước / sau" className="fixed inset-0 z-[100] flex flex-col overflow-y-auto overscroll-contain bg-[#090a0f]/95 p-3 backdrop-blur sm:p-6">
      <div className="flex items-center justify-between gap-3">
        <h2 className="truncate text-base font-semibold text-white">
          {photo.stored_base_filename ?? photo.original_base_filename} — v{version.version_number}
        </h2>
        <button ref={closeRef} type="button" onClick={onClose} className="min-h-11 shrink-0 rounded-lg px-3 py-1.5 text-sm text-zinc-300 hover:bg-white/10">
          Đóng (Esc)
        </button>
      </div>
      <div className="mt-3 flex flex-1 flex-col gap-4 lg:min-h-0 lg:flex-row">
        <BeforeAfterSlider
          className="min-h-[50dvh] flex-1"
          beforeSrc={`${API}/api/albums/${albumId}/photos/${photo.id}/view?size=preview`}
          afterSrc={`${API}/api/albums/${albumId}/photos/${photo.id}/versions/${version.id}/view?size=preview`}
          beforeLabel="Ảnh gốc"
          afterLabel={`Bản sửa v${version.version_number}`}
        />
        <aside className="w-full shrink-0 space-y-4 overflow-y-auto text-sm lg:w-80">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Phiên bản</p>
            <ul className="mt-1.5 space-y-1">
              {versions.map((v) => (
                <li key={v.id}>
                  <button
                    type="button"
                    onClick={() => setVersionId(v.id)}
                    className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left ${
                      v.id === version.id ? "bg-white/10 text-white" : "text-zinc-300 hover:bg-white/5"
                    }`}
                  >
                    <span>
                      v{v.version_number} · {v.uploaded_by === "editor" ? v.uploader_name ?? "Editor" : "Bạn"}
                      {v.is_final && <span className="ml-1 text-indigo-300">· Final</span>}
                    </span>
                    <span className="text-xs text-zinc-500">{formatDate(v.created_at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
          <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-xs text-zinc-400">
            <dt>File</dt>
            <dd className="truncate text-zinc-200" title={version.filename}>{version.filename}</dd>
            <dt>Kích thước</dt>
            <dd className="text-zinc-200">
              {version.width}×{version.height} · {formatBytes(Number(version.size_bytes ?? 0))}
            </dd>
            <dt>Ghép bằng</dt>
            <dd className="text-zinc-200">
              {{ filename: "Tên file", capture_time: "Giờ chụp", manual: "Chọn tay" }[version.match_method ?? ""] ?? "—"}
            </dd>
          </dl>
          {version.note && <p className="rounded-lg bg-zinc-900 p-2 text-zinc-300">{version.note}</p>}
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">Khách duyệt</p>
            {reviews.length === 0 ? (
              <p className="mt-1 text-zinc-500">Chưa có nhận xét.</p>
            ) : (
              <ul className="mt-1.5 space-y-2">
                {reviews.map((review) => (
                  <li key={review.id} className="rounded-lg bg-zinc-900 p-2">
                    <p className={review.decision === "approved" ? "text-emerald-300" : "text-amber-300"}>
                      {review.client_name}: {review.decision === "approved" ? "Đã duyệt" : "Yêu cầu sửa"}
                    </p>
                    {review.comment && <p className="mt-0.5 text-zinc-300">{review.comment}</p>}
                    <p className="mt-0.5 text-[11px] text-zinc-500">{formatDate(review.created_at)}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <a
              href={`${API}/api/albums/${albumId}/photos/${photo.id}/versions/${version.id}/view`}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-white/10 px-3 py-1.5 text-zinc-100 hover:bg-white/10"
            >
              Mở bản đầy đủ
            </a>
            <button type="button" onClick={() => void remove()} className="rounded-lg px-3 py-1.5 text-rose-300 hover:bg-rose-950/50">
              Xoá phiên bản
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
}

function TasksTab({ album, tasks, onChange }: { album: Album; tasks: Task[]; onChange: () => void }) {
  const [form, setForm] = useState({ title: "", assignee: "", contact: "", due: "", instructions: "", scope: "selected" as "selected" | "all" });
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const now = useNow();

  async function copyLink(task: Task) {
    if (!task.token) return;
    const url = `${window.location.origin}/e/${task.token}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(task.id);
      window.setTimeout(() => setCopied(null), 2000);
    } catch {
      window.prompt("Copy link cho editor:", url);
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    setMessage(null);
    try {
      const { data } = await api.post<{ task: Task }>(`/api/albums/${album.id}/edit-tasks`, {
        title: form.title,
        assignee_name: form.assignee,
        assignee_contact: form.contact || null,
        instructions: form.instructions || null,
        due_at: form.due ? new Date(form.due).toISOString() : null,
        photo_scope: form.scope,
      });
      setForm({ title: "", assignee: "", contact: "", due: "", instructions: "", scope: "selected" });
      await copyLink(data.task);
      setMessage({ tone: "ok", text: `Đã giao ${data.task.photo_count} ảnh — link cho editor đã được copy.` });
      onChange();
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không tạo được công việc") });
    }
  }

  async function setStatus(task: Task, status: TaskStatus) {
    await api.patch(`/api/albums/${album.id}/edit-tasks/${task.id}`, { status });
    onChange();
  }

  async function remove(task: Task) {
    if (!window.confirm(`Xoá công việc "${task.title}"? Bản chỉnh sửa editor đã nộp vẫn được giữ.`)) return;
    await api.delete(`/api/albums/${album.id}/edit-tasks/${task.id}`);
    onChange();
  }

  return (
    <section className="grid gap-5 lg:grid-cols-[22rem_1fr]">
      <form onSubmit={create} className="space-y-3 rounded-xl border border-white/10 bg-zinc-900/50 p-4">
        <h2 className="text-sm font-semibold text-white">Giao việc hậu kỳ</h2>
        <input required value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} placeholder="Tên công việc (VD: Chỉnh màu ảnh cưới) *" className={inputClass} aria-label="Tên công việc" />
        <input required value={form.assignee} onChange={(e) => setForm((f) => ({ ...f, assignee: e.target.value }))} placeholder="Tên editor *" className={inputClass} aria-label="Tên editor" />
        <input value={form.contact} onChange={(e) => setForm((f) => ({ ...f, contact: e.target.value }))} placeholder="Email / SĐT editor" className={inputClass} aria-label="Liên hệ editor" />
        <label className="block text-xs text-zinc-400">
          Hạn nộp
          <input type="datetime-local" value={form.due} onChange={(e) => setForm((f) => ({ ...f, due: e.target.value }))} className={`${inputClass} mt-1`} />
        </label>
        <textarea value={form.instructions} onChange={(e) => setForm((f) => ({ ...f, instructions: e.target.value }))} rows={3} placeholder="Hướng dẫn (tông màu, mức retouch…)" className={inputClass} aria-label="Hướng dẫn" />
        <fieldset className="text-sm text-zinc-300">
          <legend className="text-xs text-zinc-400">Ảnh giao</legend>
          <label className="mr-4 inline-flex items-center gap-1.5">
            <input type="radio" checked={form.scope === "selected"} onChange={() => setForm((f) => ({ ...f, scope: "selected" }))} />
            Ảnh khách đã chọn
          </label>
          <label className="inline-flex items-center gap-1.5">
            <input type="radio" checked={form.scope === "all"} onChange={() => setForm((f) => ({ ...f, scope: "all" }))} />
            Cả album
          </label>
        </fieldset>
        {message && (
          <p role={message.tone === "error" ? "alert" : "status"} className={`rounded-lg px-3 py-2 text-sm ${message.tone === "error" ? "bg-rose-950/50 text-rose-300" : "bg-emerald-950/50 text-emerald-300"}`}>
            {message.text}
          </p>
        )}
        <button type="submit" className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400">
          Giao việc & copy link
        </button>
      </form>

      <div>
        {tasks.length === 0 ? (
          <p className="rounded-xl border border-dashed border-white/10 p-8 text-center text-sm text-zinc-400">Chưa giao việc nào.</p>
        ) : (
          <ul className="divide-y divide-white/5 rounded-xl border border-white/10">
            {tasks.map((task) => {
              const progress = task.photo_count ? Math.round((task.submitted_count / task.photo_count) * 100) : 0;
              const overdue = task.due_at && Date.parse(task.due_at) < now && !["done", "cancelled"].includes(task.status);
              return (
                <li key={task.id} className="space-y-2 p-3 text-sm">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-medium text-white">{task.title}</p>
                      <p className="text-xs text-zinc-400">
                        {task.assignee_name}
                        {task.assignee_contact ? ` · ${task.assignee_contact}` : ""} · hạn{" "}
                        <span className={overdue ? "text-rose-300" : ""}>{formatDate(task.due_at)}</span>
                      </p>
                    </div>
                    <select
                      aria-label={`Trạng thái ${task.title}`}
                      value={task.status}
                      onChange={(e) => void setStatus(task, e.target.value as TaskStatus)}
                      className="rounded-lg border border-white/10 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 [color-scheme:dark]"
                    >
                      {(Object.keys(TASK_LABEL) as TaskStatus[]).map((status) => (
                        <option key={status} value={status}>{TASK_LABEL[status]}</option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100} aria-label="Tiến độ nộp">
                      <div className="h-full rounded-full bg-indigo-500" style={{ width: `${progress}%` }} />
                    </div>
                    <span className="text-xs tabular-nums text-zinc-400">
                      {task.submitted_count}/{task.photo_count} ảnh
                    </span>
                  </div>
                  <div className="flex gap-3 text-xs">
                    {task.token && task.status !== "cancelled" && (
                      <button type="button" onClick={() => void copyLink(task)} className="text-indigo-300 hover:text-indigo-200">
                        {copied === task.id ? "Đã copy!" : "Copy link cho editor"}
                      </button>
                    )}
                    <button type="button" onClick={() => void remove(task)} className="text-zinc-500 hover:text-rose-300">
                      Xoá
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}

function DeliveryTab({
  album,
  deliveries,
  downloads,
  approvedCount,
  withVersions,
  onChange,
}: {
  album: Album;
  deliveries: Delivery[];
  downloads: DownloadEvent[];
  approvedCount: number;
  withVersions: number;
  onChange: () => void;
}) {
  const [form, setForm] = useState({ title: "", note: "", policy: "approved" as "approved" | "latest", unlock: true });
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const { data } = await api.post<{ delivery: Delivery; warning?: string }>(`/api/albums/${album.id}/deliveries`, {
        title: form.title || undefined,
        note: form.note || null,
        policy: form.policy,
        unlock_downloads: form.unlock,
      });
      setMessage(
        data.warning
          ? { tone: "error", text: data.warning }
          : { tone: "ok", text: `Đã bàn giao ${data.delivery.photo_count} ảnh${form.unlock ? " — khách tải được ngay" : ""}.` }
      );
      setForm({ title: "", note: "", policy: "approved", unlock: true });
      onChange();
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không bàn giao được") });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="grid gap-5 lg:grid-cols-[22rem_1fr]">
      <form onSubmit={create} className="space-y-3 rounded-xl border border-white/10 bg-zinc-900/50 p-4">
        <h2 className="text-sm font-semibold text-white">Bàn giao ảnh hoàn thiện</h2>
        <p className="text-xs text-zinc-400">
          Chốt bản final cho từng ảnh — khách tải "ảnh hoàn thiện" sẽ nhận đúng bản này. {approvedCount}/{withVersions} ảnh có bản sửa đã được khách duyệt.
        </p>
        <input value={form.title} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} placeholder="Tên đợt (VD: Bàn giao lần 1)" className={inputClass} aria-label="Tên đợt bàn giao" />
        <textarea value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} rows={2} placeholder="Ghi chú" className={inputClass} aria-label="Ghi chú bàn giao" />
        <fieldset className="space-y-1 text-sm text-zinc-300">
          <legend className="text-xs text-zinc-400">Bản nào là final</legend>
          <label className="flex items-center gap-1.5">
            <input type="radio" checked={form.policy === "approved"} onChange={() => setForm((f) => ({ ...f, policy: "approved" }))} />
            Chỉ ảnh khách đã duyệt (bản mới nhất được duyệt)
          </label>
          <label className="flex items-center gap-1.5">
            <input type="radio" checked={form.policy === "latest"} onChange={() => setForm((f) => ({ ...f, policy: "latest" }))} />
            Mọi ảnh — bản sửa mới nhất, chưa có thì ảnh gốc
          </label>
        </fieldset>
        <label className="flex items-center gap-1.5 text-sm text-zinc-300">
          <input type="checkbox" checked={form.unlock} onChange={(e) => setForm((f) => ({ ...f, unlock: e.target.checked }))} />
          Mở khoá tải cho khách ngay
        </label>
        {message && (
          <p role={message.tone === "error" ? "alert" : "status"} className={`rounded-lg px-3 py-2 text-sm ${message.tone === "error" ? "bg-amber-950/50 text-amber-200" : "bg-emerald-950/50 text-emerald-300"}`}>
            {message.text}
          </p>
        )}
        <button type="submit" disabled={busy} className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50">
          {busy ? "Đang bàn giao…" : "Bàn giao"}
        </button>
      </form>

      <div className="space-y-5">
        <div>
          <h2 className="text-sm font-semibold text-white">Lịch sử bàn giao</h2>
          {deliveries.length === 0 ? (
            <p className="mt-2 text-sm text-zinc-500">Chưa bàn giao lần nào.</p>
          ) : (
            <ul className="mt-2 divide-y divide-white/5 rounded-xl border border-white/10">
              {deliveries.map((delivery) => (
                <li key={delivery.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                  <span>
                    <span className="font-medium text-white">{delivery.title}</span>
                    <span className="block text-xs text-zinc-400">
                      {formatDate(delivery.created_at)} · {delivery.photo_count} ảnh · {formatBytes(Number(delivery.total_bytes))}
                      {delivery.note ? ` · ${delivery.note}` : ""}
                    </span>
                  </span>
                  <span className="text-xs text-zinc-400">
                    {delivery.download_count} lượt tải{delivery.last_download_at ? ` · gần nhất ${formatDate(delivery.last_download_at)}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <h2 className="text-sm font-semibold text-white">Khách đã tải</h2>
          {downloads.length === 0 ? (
            <p className="mt-2 text-sm text-zinc-500">Chưa có lượt tải nào.</p>
          ) : (
            <ul className="mt-2 max-h-72 divide-y divide-white/5 overflow-y-auto rounded-xl border border-white/10">
              {downloads.map((event) => (
                <li key={event.id} className="flex justify-between gap-2 px-3 py-2 text-xs text-zinc-300">
                  <span>
                    {event.client_name ?? "Khách"} · {event.kind === "zip" ? `ZIP${event.photo_count ? ` ${event.photo_count} ảnh` : ""}` : "1 ảnh"}
                  </span>
                  <span className="text-zinc-500">{formatDate(event.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
