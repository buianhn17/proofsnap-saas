const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const multer = require("multer");
const { MIB, MAX_ALBUM_ZIP_BYTES, limitMultipartBody } = require("./uploadLimits");

async function albumZipUpload(req, res, next) {
  let directory;
  try {
    directory = await mkdtemp(join(process.env.ZIP_UPLOAD_TMP_DIR || tmpdir(), "lensproof-zip-"));
  } catch (error) {
    return next(error);
  }

  const cleanup = () => {
    void rm(directory, { recursive: true, force: true }).catch(() => {
      console.error("Không dọn được thư mục ZIP tạm.");
    });
  };
  if (res.destroyed) {
    cleanup();
    return next();
  }
  res.once("close", cleanup);

  multer({
    dest: directory,
    limits: { fileSize: MAX_ALBUM_ZIP_BYTES, files: 1, fields: 0, parts: 1 },
    streamHandler: limitMultipartBody(MAX_ALBUM_ZIP_BYTES + MIB),
    fileFilter: (_req, file, callback) => {
      if (!file.originalname.toLowerCase().endsWith(".zip")) {
        return callback(new multer.MulterError("LIMIT_UNEXPECTED_FILE", file.fieldname));
      }
      callback(null, true);
    },
  }).single("file")(req, res, (error) => {
    if (error?.code === "LIMIT_FILE_SIZE") error.maxFileBytes = MAX_ALBUM_ZIP_BYTES;
    next(error);
  });
}

module.exports = { albumZipUpload };
