// Bàn giao Ekip — đóng gói folder RAW còn giữ thành 1 file .zip ngay sau bước lọc (JPG để nguyên
// folder), theo mẫu tên Studio cấu hình cho show. Xong thì thợ chọn giữ hay xoá folder RAW gốc.

import { useEffect, useRef, useState } from "react";
import Dialog, { ghostButtonClass, primaryButtonClass, secondaryButtonClass } from "../Dialog";
import { ArchiveIcon, CheckIcon, TrashIcon } from "../Icons";
import { formatBytes, formatCount, type StudioShow } from "../../lib/studioShows";
import { fileSafeDate, renderRawZipName } from "../../lib/rawZipName";
import { deleteRawFolder, packRawFolder, planRawPack, type RawPackPlan, type RawPackResult } from "../../lib/rawZipPack";
import type { ZipProgress } from "../../lib/zipWriter";

export interface RawZipNaming {
  show: Pick<StudioShow, "shoot_date" | "class_name" | "school_name" | "invite_code" | "raw_zip_name_template">;
  crewName: string;
  role: string;
}

type Phase =
  | { kind: "idle" }
  | { kind: "packing"; progress: ZipProgress | null; startedAt: number; bytesPerSecond: number }
  | { kind: "packed"; result: RawPackResult }
  | { kind: "deleting"; result: RawPackResult }
  | { kind: "finished"; result: RawPackResult; folderDeleted: boolean };

export default function RawZipPackCard({
  root,
  folderName,
  naming,
  refreshKey,
  disabled,
  onPacked,
  onFolderDeleted,
}: {
  root: FileSystemDirectoryHandle;
  folderName: string;
  naming: RawZipNaming;
  /** Đổi khi folder RAW thay đổi trên đĩa (VD vừa chuyển ảnh loại) — đọc lại kế hoạch. */
  refreshKey: number;
  disabled?: boolean;
  onPacked: (result: RawPackResult, file: File) => void;
  onFolderDeleted: () => void;
}) {
  const [plan, setPlan] = useState<RawPackPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (phase.kind !== "idle") return;
    let cancelled = false;
    planRawPack(root, folderName)
      .then((p) => {
        if (cancelled) return;
        setPlan(p);
        setPlanError(null);
      })
      .catch((err) => !cancelled && setPlanError(err instanceof Error ? err.message : "Không đọc được folder RAW"));
    return () => {
      cancelled = true;
    };
  }, [root, folderName, refreshKey, phase.kind]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const zipName = renderRawZipName(naming.show.raw_zip_name_template, {
    ngay: fileSafeDate(naming.show.shoot_date),
    tho: naming.crewName,
    vai_tro: naming.role,
    so_file: plan?.rawCount ?? 0,
    lop: naming.show.class_name,
    truong: naming.show.school_name,
    ma_show: naming.show.invite_code,
  });

  async function pack() {
    if (!plan) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setError(null);
    setPhase({ kind: "packing", progress: null, startedAt: performance.now(), bytesPerSecond: 0 });
    try {
      const result = await packRawFolder({
        root,
        plan,
        zipName,
        signal: controller.signal,
        onProgress: (progress) => {
          const now = performance.now();
          setPhase((prev) =>
            prev.kind === "packing"
              ? { ...prev, progress, bytesPerSecond: progress.bytesDone / Math.max(0.5, (now - prev.startedAt) / 1000) }
              : prev
          );
        },
      });
      const file = await (await root.getFileHandle(result.fileName)).getFile();
      setPhase({ kind: "packed", result });
      onPacked(result, file);
    } catch (err) {
      setPhase({ kind: "idle" });
      if (err instanceof DOMException && err.name === "AbortError") setError("Đã huỷ — chưa tạo file nén nào.");
      else setError(err instanceof Error ? err.message : "Đóng gói thất bại");
    } finally {
      abortRef.current = null;
    }
  }

  async function removeOriginal(result: RawPackResult) {
    setError(null);
    setPhase({ kind: "deleting", result });
    try {
      await deleteRawFolder(root, folderName);
      setConfirmDelete(false);
      setPhase({ kind: "finished", result, folderDeleted: true });
      onFolderDeleted();
    } catch (err) {
      setPhase({ kind: "packed", result });
      setError(err instanceof Error ? err.message : "Không xoá được folder RAW gốc");
    }
  }

  const packing = phase.kind === "packing" ? phase : null;
  const percent = packing?.progress && packing.progress.bytesTotal > 0
    ? Math.min(100, (packing.progress.bytesDone / packing.progress.bytesTotal) * 100)
    : 0;
  const speed = packing?.bytesPerSecond ?? 0;
  const remainingSeconds = packing?.progress && speed > 0
    ? (packing.progress.bytesTotal - packing.progress.bytesDone) / speed
    : null;
  const result = phase.kind === "packed" || phase.kind === "deleting" || phase.kind === "finished" ? phase.result : null;

  return (
    <section aria-labelledby="raw-zip-heading" className="rounded-2xl border border-indigo-500/20 bg-indigo-500/5 p-5">
      <h3 id="raw-zip-heading" className="flex items-center gap-2 text-sm font-semibold text-white">
        <ArchiveIcon size={16} className="text-indigo-300" /> Nén RAW để bàn giao
      </h3>
      <p className="mt-1 text-xs leading-relaxed text-zinc-400">
        Đóng gói RAW còn giữ trong <code className="text-zinc-200">{folderName}</code> thành 1 file .zip cạnh folder JPG
        (JPG để nguyên). Chỉ đóng gói, không nén lại — RAW đã được máy ảnh nén sẵn nên chạy gần bằng tốc độ ổ đĩa. Ảnh không
        rời khỏi máy bạn.
      </p>

      {planError && <p role="alert" className="mt-3 text-xs text-rose-300">{planError}</p>}

      {!result && plan && (
        <dl className="mt-4 grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
          <div className="rounded-xl border border-white/5 bg-zinc-950/40 px-3 py-2">
            <dt className="text-zinc-500">Sẽ đóng gói</dt>
            <dd className="mt-0.5 tabular-nums text-zinc-100">
              {formatCount(plan.rawCount)} RAW{plan.sidecarCount > 0 ? ` + ${formatCount(plan.sidecarCount)} file kèm (.xmp…)` : ""}
            </dd>
          </div>
          <div className="rounded-xl border border-white/5 bg-zinc-950/40 px-3 py-2">
            <dt className="text-zinc-500">Dung lượng file nén</dt>
            <dd className="mt-0.5 tabular-nums text-zinc-100">{formatBytes(plan.zipBytes)} (cần trống tương đương)</dd>
          </div>
          <div className="min-w-0 rounded-xl border border-white/5 bg-zinc-950/40 px-3 py-2">
            <dt className="text-zinc-500">Tên file (theo mẫu của Studio)</dt>
            <dd className="mt-0.5 break-all font-mono text-zinc-100">{zipName}</dd>
          </div>
        </dl>
      )}

      {packing && (
        <div className="mt-4">
          <div className="flex items-center justify-between gap-3 text-xs text-zinc-300" aria-live="polite">
            <span className="min-w-0 truncate">
              {packing.progress?.currentName ?? "Đang chuẩn bị…"}
            </span>
            <span className="shrink-0 tabular-nums">
              {formatCount(packing.progress?.entriesDone ?? 0)}/{formatCount(packing.progress?.entriesTotal ?? plan?.entries.length ?? 0)} file
              {speed > 0 && ` · ${formatBytes(speed)}/s`}
              {remainingSeconds !== null && remainingSeconds > 5 && ` · còn ~${Math.ceil(remainingSeconds / 60)} phút`}
            </span>
          </div>
          <div
            className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/5"
            role="progressbar"
            aria-label="Tiến độ đóng gói RAW"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(percent)}
          >
            <div className="h-full rounded-full bg-indigo-400 transition-[width] duration-300" style={{ width: `${percent}%` }} />
          </div>
          <button
            type="button"
            onClick={() => abortRef.current?.abort()}
            className="mt-3 text-xs font-semibold text-zinc-300 underline underline-offset-2 hover:text-white"
          >
            Huỷ đóng gói
          </button>
        </div>
      )}

      {result && (
        <div className="mt-4 rounded-xl border border-emerald-500/20 bg-emerald-950/30 p-4 text-xs text-emerald-100">
          <p className="flex items-start gap-2">
            <CheckIcon size={14} className="mt-0.5 shrink-0 text-emerald-300" />
            <span>
              Đã tạo <strong className="break-all font-mono text-emerald-50">{result.fileName}</strong> —{" "}
              {formatCount(result.rawCount)} RAW, {formatBytes(result.bytes)}. Đã đọc lại mục lục: đủ và đúng tên từng file.
            </span>
          </p>
          {phase.kind === "finished" ? (
            <p className="mt-2 text-emerald-200">
              {phase.folderDeleted
                ? `Đã xoá folder RAW gốc "${folderName}". Upload file .zip và folder JPG lên Drive rồi sang bước 3.`
                : `Giữ folder RAW gốc trên máy. Khi upload lên Drive chỉ chọn file .zip và folder JPG.`}
            </p>
          ) : (
            <>
              <p className="mt-3 text-emerald-200">Folder RAW gốc “{folderName}” xử lý thế nào?</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setPhase({ kind: "finished", result, folderDeleted: false })}
                  disabled={phase.kind === "deleting"}
                  className={`${secondaryButtonClass} px-3 py-1.5 text-xs`}
                >
                  Giữ lại trên máy
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  disabled={phase.kind === "deleting"}
                  className="inline-flex items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-semibold text-rose-200 transition hover:bg-rose-500/20 disabled:opacity-50"
                >
                  <TrashIcon size={12} /> Xoá folder RAW gốc
                </button>
              </div>
            </>
          )}
          {phase.kind === "finished" && !phase.folderDeleted && (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="mt-2 text-[11px] font-semibold text-rose-200 underline underline-offset-2 hover:text-rose-100"
            >
              Đổi ý: xoá folder RAW gốc
            </button>
          )}
        </div>
      )}

      {error && <p role="alert" className="mt-3 text-xs text-rose-300">{error}</p>}

      {!result && !packing && (
        <button
          type="button"
          onClick={pack}
          disabled={disabled || !plan || plan.entries.length === 0}
          className={`${primaryButtonClass} mt-4`}
        >
          <ArchiveIcon size={15} /> Nén {plan ? formatCount(plan.rawCount) : ""} RAW thành file .zip
        </button>
      )}

      <Dialog
        open={confirmDelete && result !== null}
        onClose={() => setConfirmDelete(false)}
        dismissible={phase.kind !== "deleting"}
        size="sm"
        title={`Xoá folder RAW gốc “${folderName}”?`}
        description="Xoá vĩnh viễn, không vào thùng rác, không hoàn tác"
        icon={<TrashIcon size={18} />}
        footer={
          <>
            <button type="button" onClick={() => setConfirmDelete(false)} disabled={phase.kind === "deleting"} className={ghostButtonClass}>
              Hủy
            </button>
            <button
              type="button"
              onClick={() => result && removeOriginal(result)}
              disabled={phase.kind === "deleting"}
              className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-rose-500 disabled:opacity-60"
            >
              {phase.kind === "deleting" ? "Đang xoá…" : "Xoá vĩnh viễn"}
            </button>
          </>
        }
      >
        <p className="text-sm text-zinc-300">
          RAW đã nằm đủ trong <code className="break-all text-white">{result?.fileName}</code> (đã kiểm tra mục lục). Folder gốc sẽ
          bị xoá khỏi máy để giải phóng {plan ? formatBytes(plan.sourceBytes) : "dung lượng"}. Chỉ xoá khi bạn có bản sao lưu thẻ
          nhớ theo cam kết 45 ngày.
        </p>
      </Dialog>
    </section>
  );
}
