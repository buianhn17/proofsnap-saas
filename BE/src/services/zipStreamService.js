const { finished } = require("node:stream/promises");
const { default: ZipStream } = require("zip-stream");
const { downloadFileStream } = require("./googleDriveService");

// Bước 4.2 / Sprint 3 — nén ZIP dạng STREAMING: không buffer album vào RAM hay đĩa, file nào
// tải từ Drive xong là đẩy thẳng vào archive, archive pipe thẳng ra response.
//
// Sprint 3:
// - Mỗi lúc chỉ MỞ 1 stream Drive (trước đây append hết 1 lượt -> mở song song cả trăm kết nối
//   tới Drive, dễ dính rate limit và giữ RAM của mọi stream đang chờ).
// - store (không nén lại): JPG/RAW đã nén sẵn, deflate chỉ tốn CPU mà không nhỏ đi.
// - Khách huỷ tải giữa chừng (đóng tab) -> dừng ngay, không tải tiếp phần còn lại từ Drive.
// - 1 file không mở được (đã xoá trên Drive, lỗi tạm thời đã hết lượt thử lại) -> bỏ qua và ghi
//   vào _LOI_TAI_FILE.txt trong ZIP, thay vì làm hỏng cả file ZIP như trước.
// - ZIP > 4 GB / > 65535 file: zip-stream tự chuyển sang ZIP64.
// Header response PHẢI được set bởi caller TRƯỚC khi gọi (không trả lỗi JSON giữa chừng được).

const ERROR_REPORT_NAME = "_LOI_TAI_FILE.txt";

/** Tên duy nhất trong ZIP: trùng thì thêm " (2)", " (3)"... trước đuôi file. */
function uniqueEntryName(name, used) {
  if (!used.has(name.toLowerCase())) {
    used.add(name.toLowerCase());
    return name;
  }
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n += 1) {
    const candidate = `${stem} (${n})${ext}`;
    if (!used.has(candidate.toLowerCase())) {
      used.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

async function untilStopped(operation, signal) {
  let onAbort;
  const stopped = new Promise((resolve) => {
    onAbort = () => resolve();
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([operation, stopped]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * @param {import("express").Response} res
 * @param {string} photographerId
 * @param {{ driveFileId: string, name: string }[]} entries
 * @returns {Promise<{ written: number, failed: string[], aborted: boolean }>}
 */
async function streamFilesAsZip(res, photographerId, entries) {
  const archive = new ZipStream({ store: true });
  const cancellation = new AbortController();
  const { signal } = cancellation;
  let activeStream;
  let aborted = false;
  let failedArchive = false;
  const stop = () => {
    cancellation.abort();
    archive.unpipe(res);
    archive.destroy();
    activeStream?.destroy();
  };
  const onClose = () => {
    if (!res.writableFinished && !failedArchive) {
      aborted = true;
      stop();
    }
  };
  const onArchiveError = (error) => {
    if (signal.aborted) return;
    failedArchive = true;
    console.error("Lỗi khi nén ZIP:", error.message);
    stop();
    res.destroy(error);
  };
  archive.on("warning", (err) => console.error("Cảnh báo khi nén ZIP:", err.message));
  archive.on("error", onArchiveError);
  res.once("close", onClose);
  const responseDone = finished(res, { readable: false, cleanup: true }).catch(onArchiveError);
  if (res.destroyed) onClose();
  if (!signal.aborted) archive.pipe(res);

  const used = new Set([ERROR_REPORT_NAME.toLowerCase()]);
  const failed = [];
  let written = 0;
  try {
    for (const entry of entries) {
      if (signal.aborted) break;
      try {
        activeStream = await untilStopped(downloadFileStream(photographerId, entry.driveFileId, { signal }).then((stream) => {
          if (signal.aborted) stream.destroy();
          return stream;
        }), signal);
      } catch (error) {
        if (signal.aborted) break;
        failed.push(`${entry.name}: ${error.message}`);
        continue;
      }
      if (signal.aborted) {
        activeStream?.destroy();
        break;
      }
      const stream = activeStream;
      const onStreamError = (error) => {
        failed.push(`${entry.name}: ${error.message}`);
        onArchiveError(error);
      };
      stream.once("error", onStreamError);
      try {
        const entryDone = new Promise((resolve, reject) => {
          archive.entry(stream, { name: uniqueEntryName(entry.name, used) },
            (error) => error ? reject(error) : resolve());
        });
        await untilStopped(entryDone, signal);
        if (!signal.aborted) written += 1;
      } finally {
        stream.off("error", onStreamError);
        activeStream = null;
      }
    }

    if (!signal.aborted) {
      if (failed.length > 0) {
        const report = Buffer.from(`Không tải được ${failed.length} file khi đóng gói:\r\n${failed.join("\r\n")}\r\n`);
        await untilStopped(new Promise((resolve, reject) => {
          archive.entry(report, { name: ERROR_REPORT_NAME }, (error) => error ? reject(error) : resolve());
        }), signal);
      }
      if (!signal.aborted) archive.finalize();
      await responseDone;
    }
  } catch (error) {
    onArchiveError(error);
  } finally {
    res.off("close", onClose);
  }
  return { written, failed, aborted };
}

/** Tương thích cũ (Client Portal tải ảnh hoàn thiện): ZIP các bản preview JPG. */
async function streamPhotosAsZip(res, photographerId, photos) {
  return streamFilesAsZip(
    res,
    photographerId,
    photos.map((photo) => ({
      driveFileId: photo.drive_file_id,
      // Tên lưu trữ duy nhất trong album — 2 máy ảnh cùng đánh số IMG_0001 không đè nhau.
      name: `${photo.download_base_filename || photo.original_base_filename}.jpg`,
    }))
  );
}

/** Tên file trong ZIP theo loại: preview/jpg -> "<tên>.jpg", raw -> "<tên>.<đuôi RAW>". */
function zipEntryName(photo, kind) {
  const base = photo.download_base_filename || photo.original_base_filename;
  if (kind !== "raw") return `${base}.jpg`;
  const ext = (photo.raw_filename ?? "").split(".").pop()?.toLowerCase() || "raw";
  return `${base}.${ext}`;
}

/** Content-Disposition an toàn cho tên tiếng Việt (RFC 6266 / 5987). */
function attachmentHeader(filename) {
  const ascii = filename.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D")
    .replace(/[^a-zA-Z0-9 ._-]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

module.exports = { streamFilesAsZip, streamPhotosAsZip, zipEntryName, attachmentHeader, uniqueEntryName };
