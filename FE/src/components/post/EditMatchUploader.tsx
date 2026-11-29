// Sprint 5 — chọn file/thư mục ảnh đã chỉnh sửa -> tự ghép với ảnh gốc (matchEdits.ts) -> bảng
// kiểm tra (khớp / mơ hồ / không khớp, chọn tay được) -> nộp thành phiên bản. Dùng chung cho
// trang Hậu kỳ của PTG và cổng làm việc của editor.
import { useId, useMemo, useRef, useState } from "react";
import { matchEditedFiles, type MatchablePhoto, type MatchResult } from "../../lib/postProduction/matchEdits";
import {
  isJpegName,
  readCapturedAt,
  uploadEditedFiles,
  type EditMatchMethod,
  type EditUploadState,
} from "../../lib/postProduction/editUpload";

export interface UploaderPhoto extends MatchablePhoto {
  label: string;
}

interface Row {
  file: File;
  match: MatchResult;
  photoId: string;
  method: EditMatchMethod;
  state: EditUploadState;
}

interface Props {
  photos: UploaderPhoto[];
  /** URL POST nộp phiên bản cho 1 ảnh. */
  uploadUrl: (photoId: string) => string;
  onUploaded?: () => void;
  disabled?: boolean;
}

const STATUS_STYLE: Record<MatchResult["status"], string> = {
  matched: "text-emerald-300",
  ambiguous: "text-amber-300",
  unmatched: "text-rose-300",
};

export default function EditMatchUploader({ photos, uploadUrl, onUploaded, disabled = false }: Props) {
  const id = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [reading, setReading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [skipped, setSkipped] = useState(0);
  const photoById = useMemo(() => new Map(photos.map((p) => [p.id, p])), [photos]);

  async function handleFiles(list: FileList | null) {
    if (!list || list.length === 0) return;
    const all = Array.from(list);
    const jpgs = all.filter((file) => isJpegName(file.name));
    setSkipped(all.length - jpgs.length);
    setReading(true);
    const capturedAt = await Promise.all(jpgs.map(readCapturedAt));
    const matches = matchEditedFiles(
      jpgs.map((file, index) => ({ name: file.name, capturedAtMs: capturedAt[index] })),
      photos
    );
    setRows(
      jpgs.map((file, index) => {
        const match = matches[index];
        return {
          file,
          match,
          photoId: match.status === "matched" ? match.photoId : "",
          method: match.status === "matched" ? match.method : "manual",
          state: { status: "queued" },
        };
      })
    );
    setReading(false);
    if (fileRef.current) fileRef.current.value = "";
    if (folderRef.current) folderRef.current.value = "";
  }

  function choosePhoto(index: number, photoId: string) {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, photoId, method: "manual" } : row)));
  }

  async function upload() {
    const ready = rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.photoId && row.state.status !== "done");
    if (ready.length === 0) return;
    setUploading(true);
    await uploadEditedFiles(
      ready.map(({ row }) => ({ file: row.file, photoId: row.photoId, matchMethod: row.method })),
      uploadUrl,
      (itemIndex, state) => {
        const rowIndex = ready[itemIndex].index;
        setRows((prev) => prev.map((row, i) => (i === rowIndex ? { ...row, state } : row)));
      }
    );
    setUploading(false);
    onUploaded?.();
  }

  const counts = {
    matched: rows.filter((r) => r.match.status === "matched").length,
    needsChoice: rows.filter((r) => !r.photoId).length,
    done: rows.filter((r) => r.state.status === "done").length,
  };
  // 2 file cùng trỏ vào 1 ảnh -> sẽ thành 2 phiên bản liên tiếp; báo để PTG/editor để ý.
  const targetCounts = new Map<string, number>();
  for (const row of rows) if (row.photoId) targetCounts.set(row.photoId, (targetCounts.get(row.photoId) ?? 0) + 1);

  return (
    <div className="rounded-xl border border-white/10 bg-zinc-950/50 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={fileRef}
          id={`${id}-files`}
          type="file"
          multiple
          accept=".jpg,.jpeg,image/jpeg"
          className="sr-only"
          onChange={(e) => void handleFiles(e.target.files)}
        />
        <input
          ref={folderRef}
          id={`${id}-folder`}
          type="file"
          // @ts-expect-error — thuộc tính chọn thư mục của Chromium/Safari (không có trong typings React)
          webkitdirectory=""
          className="sr-only"
          onChange={(e) => void handleFiles(e.target.files)}
        />
        <label
          htmlFor={`${id}-files`}
          className={`cursor-pointer rounded-lg bg-indigo-500 px-3 py-1.5 text-sm font-semibold text-white hover:bg-indigo-400 ${disabled ? "pointer-events-none opacity-50" : ""}`}
        >
          Chọn file đã chỉnh sửa
        </label>
        <label
          htmlFor={`${id}-folder`}
          className={`cursor-pointer rounded-lg border border-white/10 px-3 py-1.5 text-sm text-zinc-100 hover:bg-white/10 ${disabled ? "pointer-events-none opacity-50" : ""}`}
        >
          Chọn cả thư mục
        </label>
        <span className="text-xs text-zinc-500">JPG ≤ 80 MB. Tự ghép theo tên file, dự phòng theo giờ chụp EXIF.</span>
      </div>

      {reading && <p className="mt-2 text-sm text-zinc-400">Đang đọc EXIF và ghép file…</p>}
      {skipped > 0 && <p className="mt-2 text-xs text-zinc-500">Bỏ qua {skipped} file không phải JPG.</p>}

      {rows.length > 0 && (
        <>
          <p className="mt-3 text-sm text-zinc-300">
            {rows.length} file · khớp tự động {counts.matched} · cần chọn tay {counts.needsChoice} · đã nộp {counts.done}
          </p>
          <div className="mt-2 max-h-96 overflow-auto rounded-lg border border-white/10">
            <table className="w-full text-left text-sm">
              <thead className="sticky top-0 bg-zinc-900 text-xs text-zinc-400">
                <tr>
                  <th className="px-2 py-1.5 font-medium">File đã sửa</th>
                  <th className="px-2 py-1.5 font-medium">Ảnh gốc</th>
                  <th className="px-2 py-1.5 font-medium">Trạng thái</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {rows.map((row, index) => {
                  const options =
                    row.match.status === "ambiguous" ? row.match.candidates.map((cid) => photoById.get(cid)!).filter(Boolean) : photos;
                  return (
                    <tr key={`${row.file.name}-${index}`}>
                      <td className="max-w-[12rem] truncate px-2 py-1.5 text-zinc-100" title={row.file.name}>
                        {row.file.name}
                      </td>
                      <td className="px-2 py-1.5">
                        <select
                          aria-label={`Ảnh gốc cho ${row.file.name}`}
                          value={row.photoId}
                          disabled={uploading || row.state.status === "done"}
                          onChange={(e) => choosePhoto(index, e.target.value)}
                          className="w-full max-w-[14rem] rounded border border-white/10 bg-zinc-900 px-1.5 py-1 text-xs text-zinc-100 [color-scheme:dark]"
                        >
                          <option value="">— Chọn ảnh gốc —</option>
                          {options.map((photo) => (
                            <option key={photo.id} value={photo.id}>
                              {photo.label}
                            </option>
                          ))}
                        </select>
                        {row.photoId && (targetCounts.get(row.photoId) ?? 0) > 1 && (
                          <span className="ml-1 text-[11px] text-amber-300">trùng ảnh</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-2 py-1.5 text-xs">
                        {row.state.status === "queued" && (
                          <span className={STATUS_STYLE[row.match.status]}>
                            {row.match.status === "matched"
                              ? row.method === "capture_time"
                                ? "Khớp giờ chụp"
                                : row.method === "manual"
                                  ? "Chọn tay"
                                  : "Khớp tên"
                              : row.photoId
                                ? "Chọn tay"
                                : row.match.status === "ambiguous"
                                  ? "Nhiều ảnh trùng tên"
                                  : "Không khớp"}
                          </span>
                        )}
                        {row.state.status === "uploading" && <span className="text-zinc-300">Đang nộp {row.state.progress}%</span>}
                        {row.state.status === "done" && (
                          <span className="text-emerald-300">
                            {row.state.duplicate ? "Đã có (trùng)" : `Đã nộp v${row.state.versionNumber}`}
                          </span>
                        )}
                        {row.state.status === "error" && <span className="text-rose-300">{row.state.message}</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => void upload()}
              disabled={uploading || disabled || rows.every((r) => !r.photoId || r.state.status === "done")}
              className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
            >
              {uploading ? "Đang nộp…" : `Nộp ${rows.filter((r) => r.photoId && r.state.status !== "done").length} bản chỉnh sửa`}
            </button>
            <button type="button" onClick={() => setRows([])} disabled={uploading} className="text-sm text-zinc-400 hover:text-white">
              Xoá danh sách
            </button>
          </div>
        </>
      )}
    </div>
  );
}
