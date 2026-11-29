// Sprint 3 — PTG tải ZIP album (streaming) theo loại file: preview / JPG gốc / RAW gốc, toàn bộ
// album hoặc chỉ ảnh khách đã chọn.
const albumModel = require("../models/albumModel");
const photoModel = require("../models/photoModel");
const { streamFilesAsZip, zipEntryName, attachmentHeader } = require("../services/zipStreamService");

const KIND_LABEL = { preview: "preview", jpg: "JPG goc", raw: "RAW" };

async function downloadAlbumZip(req, res, next) {
  try {
    const album = await albumModel.findByIdForPhotographer(req.params.albumId, req.photographer.photographerId);
    if (!album) return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });

    const kind = req.query.kind ?? "preview";
    const scope = req.query.scope ?? "all";
    if (!KIND_LABEL[kind] || !["all", "selected"].includes(scope)) {
      return res.status(400).json({ error: "INVALID_ZIP_OPTIONS", message: "kind/scope không hợp lệ" });
    }
    const photos = await photoModel.listForZip(album.id, { kind, selectedOnly: scope === "selected" });
    if (photos.length === 0) {
      return res.status(404).json({
        error: "NO_FILES_FOR_ZIP",
        message: kind === "preview"
          ? "Không có ảnh nào để đóng gói"
          : `Album chưa lưu file ${KIND_LABEL[kind]} nào — kiểm tra chính sách lưu trữ của album`,
      });
    }

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", attachmentHeader(`${album.name} - ${KIND_LABEL[kind]}.zip`));
    res.setHeader("X-Zip-File-Count", String(photos.length));
    await streamFilesAsZip(
      res,
      album.photographer_id,
      photos.map((photo) => ({ driveFileId: photo.zip_drive_file_id, name: zipEntryName(photo, kind) }))
    );
  } catch (error) {
    if (res.headersSent) return res.destroy(error);
    next(error);
  }
}

module.exports = { downloadAlbumZip };
