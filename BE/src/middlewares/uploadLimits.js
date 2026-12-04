const MIB = 1024 * 1024;
const MAX_ALBUM_ZIP_BYTES = 2 * 1024 * MIB;
const MAX_PHOTO_BODY_BYTES = 64 * MIB;
const MAX_VERSION_BODY_BYTES = 81 * MIB;
const MAX_SELFIE_BODY_BYTES = 9 * MIB;

function bodyLimitError(bytes) {
  const error = new Error(`Tổng dung lượng tải lên vượt quá ${bytes / MIB} MiB.`);
  error.statusCode = 413;
  error.code = "UPLOAD_BODY_TOO_LARGE";
  return error;
}

// Count multipart bytes before they reach Multer, including requests without Content-Length.
function limitMultipartBody(maxBytes) {
  return (req, parser) => {
    if (Number(req.get("content-length")) > maxBytes) {
      parser.destroy(bodyLimitError(maxBytes));
      return;
    }

    let received = 0;
    const cleanup = () => req.removeListener("data", count);
    const count = (chunk) => {
      received += chunk.length;
      if (received > maxBytes) {
        cleanup();
        req.unpipe(parser);
        parser.destroy(bodyLimitError(maxBytes));
      }
    };

    parser.once("close", cleanup);
    req.on("data", count);
    req.pipe(parser);
  };
}

// Keep the slot until parsing and the async handler finish, including after client disconnect.
function uploadGate(max, code, message) {
  let active = 0;
  return (parse, handle) => (req, res, next) => {
    if (active >= max) {
      res.setHeader("Retry-After", "5");
      return res.status(503).json({ error: code, message, retryable: true });
    }
    active += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active -= 1;
    };
    const parsed = async (error) => {
      try {
        if (error) next(error);
        else if (!res.destroyed) await handle(req, res, next);
      } catch (failure) {
        next(failure);
      } finally {
        release();
      }
    };

    try {
      Promise.resolve(parse(req, res, parsed)).catch(parsed);
    } catch (error) {
      void parsed(error);
    }
  };
}

const bufferedUpload = uploadGate(3, "UPLOAD_BUSY",
  "Máy chủ đang xử lý ảnh tải lên. Vui lòng thử lại sau vài giây.");
const archiveUpload = uploadGate(1, "ZIP_UPLOAD_BUSY",
  "Máy chủ đang xử lý một gói ZIP khác. Vui lòng thử lại sau.");

module.exports = {
  MIB, MAX_ALBUM_ZIP_BYTES, MAX_PHOTO_BODY_BYTES, MAX_VERSION_BODY_BYTES,
  MAX_SELFIE_BODY_BYTES, limitMultipartBody, bufferedUpload, archiveUpload,
};
