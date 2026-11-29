// Sprint 5 — khách xem bản chỉnh sửa (Before / After) và duyệt / yêu cầu sửa tiếp.
const crypto = require("node:crypto");
const redis = require("../config/redis");
const versionModel = require("../models/photoVersionModel");
const { applyWatermark } = require("../services/watermarkService");
const { resizeToLongEdge } = require("../services/thumbnailService");
const { downloadFileBuffer } = require("../services/googleDriveService");
const { versionFileForSize } = require("../services/versionService");
const { setImageResourcePolicy } = require("../utils/imageHeaders");
const gallery = require("./clientGalleryController");

const CACHE_TTL_SECONDS = 60 * 60 * 24;
const SIZE_EDGE = { thumb: 480, preview: 2000 };

function httpError(statusCode, code, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

/** GET /:albumId/edits — phiên bản mới nhất của từng ảnh + nhận xét gần nhất của chính khách. */
async function listEdits(req, res, next) {
  try {
    const { album } = req.clientAccess;
    const { client } = await gallery.currentClientAndGroup(req);
    const latest = await versionModel.listLatestForAlbum(album.id);
    const edits = await Promise.all(
      latest.map(async (version) => {
        const reviews = client ? await versionModel.listReviews(version.id, client.id) : [];
        return {
          photo_id: version.photo_id,
          photo_name: version.download_base_filename,
          version_id: version.id,
          version_number: version.version_number,
          review_status: reviews.at(-1)?.decision ?? "pending",
          is_final: version.is_final === true,
          note: version.note,
          created_at: version.created_at,
          reviews: reviews.map(({ decision, comment, created_at: createdAt, client_name: clientName }) => ({
            decision,
            comment,
            created_at: createdAt,
            client_name: clientName,
          })),
        };
      })
    );
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ edits });
  } catch (error) {
    next(error);
  }
}

/** GET /:albumId/photos/:photoId/versions/:versionId/view?size=thumb|preview — watermark như ảnh gốc. */
async function viewVersion(req, res, next) {
  setImageResourcePolicy(res);
  try {
    const { album } = req.clientAccess;
    const version = await versionModel.findForAlbum(req.params.versionId, album.id);
    if (!version || version.photo_id !== req.params.photoId) throw httpError(404, "VERSION_NOT_FOUND", "Không tìm thấy phiên bản");
    const size = SIZE_EDGE[req.query.size] ? req.query.size : "preview";
    const identity = album.watermark_enabled
      ? crypto.createHash("sha256").update(`${req.client.clientName}|${req.client.clientPhone}`).digest("hex")
      : "plain";
    const cacheKey = `version:${version.id}:${size}:${identity}`;
    const cached = await redis.get(cacheKey).catch(() => null);
    res.setHeader("Content-Type", "image/jpeg");
    if (cached) return res.send(Buffer.from(cached, "base64"));

    let image = await downloadFileBuffer(album.photographer_id, versionFileForSize(version, size));
    image = await resizeToLongEdge(image, SIZE_EDGE[size], 85);
    if (album.watermark_enabled) {
      image = await applyWatermark(image, `${req.client.clientName} • ${req.client.clientPhone}`);
    }
    redis.set(cacheKey, image.toString("base64"), "EX", CACHE_TTL_SECONDS).catch(() => {});
    res.send(image);
  } catch (error) {
    next(error);
  }
}

/** POST /:albumId/versions/:versionId/review { decision: approved|changes_requested, comment } */
async function reviewVersion(req, res, next) {
  try {
    const { album } = req.clientAccess;
    const version = await versionModel.findForAlbum(req.params.versionId, album.id);
    if (!version) throw httpError(404, "VERSION_NOT_FOUND", "Không tìm thấy phiên bản");
    const { decision } = req.body || {};
    if (!["approved", "changes_requested"].includes(decision)) {
      throw httpError(400, "INVALID_REVIEW", "decision phải là approved hoặc changes_requested");
    }
    const comment = typeof req.body.comment === "string" ? req.body.comment.trim().slice(0, 2000) : "";
    if (decision === "changes_requested" && !comment) {
      throw httpError(400, "REVIEW_COMMENT_REQUIRED", "Hãy ghi rõ cần chỉnh sửa thêm điều gì");
    }
    const { client } = await gallery.ensureClient(req);
    const review = await versionModel.addReview({
      versionId: version.id,
      clientId: client.id,
      decision,
      comment: comment || null,
    });
    res.status(201).json({ review, review_status: decision });
  } catch (error) {
    next(error);
  }
}

module.exports = { listEdits, viewVersion, reviewVersion };
