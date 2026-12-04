const { google } = require("googleapis");
const { Readable } = require("node:stream");
const { createReadStream } = require("node:fs");
const { decrypt } = require("../utils/crypto");
const { findById, updateDriveRootFolder } = require("../models/photographerModel");
const { classifyDriveError, driveHttpError, withDriveRetry } = require("../utils/driveErrors");

const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
const ROOT_FOLDER_NAME = "LensProof";
const ALBUMS_FOLDER_NAME = "Albums";
// Thumbnail (~480px) nằm trong thư mục con riêng của album — thư mục album chỉ chứa ảnh
// preview mà PTG/khách nhìn thấy, không lẫn file thumbnail kỹ thuật.
const THUMBNAILS_FOLDER_NAME = "_thumbnails";
// Sprint 3 — file gốc JPG/RAW (theo storage_policy của album) nằm trong thư mục con riêng.
const ORIGINALS_FOLDER_NAME = "_originals";
// `${albumFolderId}/${tên thư mục con}` -> id: tránh 1 lần tra cứu Drive cho mỗi ảnh upload.
const subfolderCache = new Map();
const DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";

function createPhotographerOAuthClient(refreshToken) {
  const client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
  client.setCredentials({ refresh_token: refreshToken });
  return client;
}

// Drive client theo từng PTG, dùng lại giữa các request. OAuth2Client giữ access token đã
// xin và tự xin lại khi gần hết hạn (gộp các lần xin đồng thời thành 1) — trước đây mỗi lần
// gọi tạo client mới nên MỖI ẢNH upload đều tốn thêm 1 vòng xin token từ Google. Khoá theo
// cả refresh token đã mã hoá: PTG kết nối lại Google (token mới) thì tạo client mới.
const driveClients = new Map();

async function getDriveForPhotographer(photographerId) {
  const photographer = await findById(photographerId);
  if (!photographer) {
    const error = new Error("Không tìm thấy nhiếp ảnh gia");
    error.statusCode = 404;
    error.code = "PHOTOGRAPHER_NOT_FOUND";
    throw error;
  }

  const cached = driveClients.get(photographerId);
  if (cached && cached.encryptedToken === photographer.oauth_refresh_token_encrypted) {
    return { drive: cached.drive, auth: cached.auth, photographer };
  }

  const refreshToken = decrypt(photographer.oauth_refresh_token_encrypted);
  const auth = createPhotographerOAuthClient(refreshToken);
  const drive = google.drive({ version: "v3", auth });
  driveClients.set(photographerId, {
    encryptedToken: photographer.oauth_refresh_token_encrypted,
    drive,
    auth,
  });
  return { drive, auth, photographer };
}

/** Access token ngắn hạn (scope drive.file) của PTG. */
async function getAccessToken(photographerId) {
  const { auth } = await getDriveForPhotographer(photographerId);
  const { token } = await auth.getAccessToken();
  if (!token) {
    const error = new Error("invalid_grant: không lấy được access token Google");
    error.isDriveError = true;
    throw error;
  }
  return { token, expiresAt: auth.credentials?.expiry_date ?? null };
}

async function findFolder(drive, name, parentId) {
  const parentFilter = parentId ? ` and '${parentId}' in parents` : "";
  const response = await withDriveRetry(() => drive.files.list({
    q: `name = '${name.replace(/'/g, "\\'")}' and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false${parentFilter}`,
    fields: "files(id, name, parents, webViewLink)",
    spaces: "drive",
    pageSize: 10,
  }));
  return response.data.files[0] || null;
}

async function createFolder(drive, name, parentId) {
  const response = await drive.files.create({
    requestBody: {
      name,
      mimeType: FOLDER_MIME_TYPE,
      ...(parentId ? { parents: [parentId] } : {}),
    },
    fields: "id, name, parents, webViewLink",
  });
  return response.data;
}

async function findOrCreateFolder(drive, name, parentId) {
  return (await findFolder(drive, name, parentId)) || createFolder(drive, name, parentId);
}

async function setupPhotographerDrive(photographerId) {
  const { drive, photographer } = await getDriveForPhotographer(photographerId);
  const rootFolder = await findOrCreateFolder(drive, ROOT_FOLDER_NAME);
  const albumsFolder = await findOrCreateFolder(drive, ALBUMS_FOLDER_NAME, rootFolder.id);

  if (photographer.drive_root_folder_id !== rootFolder.id) {
    await updateDriveRootFolder(photographerId, rootFolder.id);
  }

  return {
    rootFolder,
    albumsFolder,
  };
}

async function checkPhotographerDrive(photographerId) {
  const { drive, photographer } = await getDriveForPhotographer(photographerId);
  const rootFolder = photographer.drive_root_folder_id
    ? await drive.files.get({
        fileId: photographer.drive_root_folder_id,
        fields: "id, name, parents, webViewLink, trashed",
      })
    : null;

  return {
    connected: true,
    rootFolder: rootFolder?.data || null,
  };
}

/**
 * Sprint 3 — dung lượng Drive của PTG. limit = null: tài khoản không giới hạn (Workspace).
 * Số liệu Google trả dạng chuỗi -> đổi sang number.
 */
async function getStorageQuota(photographerId) {
  const { drive } = await getDriveForPhotographer(photographerId);
  const response = await withDriveRetry(() =>
    drive.about.get({ fields: "storageQuota(limit,usage,usageInDrive,usageInDriveTrash),user(emailAddress)" })
  );
  const quota = response.data.storageQuota ?? {};
  const toNumber = (value) => (value === undefined || value === null ? null : Number(value));
  const limit = toNumber(quota.limit);
  const usage = toNumber(quota.usage) ?? 0;
  return {
    limit_bytes: limit,
    usage_bytes: usage,
    usage_in_drive_bytes: toNumber(quota.usageInDrive),
    usage_in_trash_bytes: toNumber(quota.usageInDriveTrash),
    free_bytes: limit === null ? null : Math.max(0, limit - usage),
    email: response.data.user?.emailAddress ?? null,
  };
}

async function createAlbumFolder(photographerId, albumName) {
  const { drive, photographer } = await getDriveForPhotographer(photographerId);
  const rootFolder = photographer.drive_root_folder_id
    ? { id: photographer.drive_root_folder_id }
    : (await setupPhotographerDrive(photographerId)).rootFolder;
  const albumsFolder = await findOrCreateFolder(drive, ALBUMS_FOLDER_NAME, rootFolder.id);
  return findOrCreateFolder(drive, albumName, albumsFolder.id);
}

async function deleteFolder(photographerId, folderId) {
  const { drive } = await getDriveForPhotographer(photographerId);
  await drive.files.delete({ fileId: folderId });
}

async function uploadJpeg(photographerId, folderId, file) {
  const { drive } = await getDriveForPhotographer(photographerId);
  // Body stream tạo lại trong mỗi lần thử — stream lần trước đã bị đọc hết.
  const response = await withDriveRetry(() =>
    drive.files.create({
      requestBody: {
        name: file.originalname,
        parents: [folderId],
        mimeType: "image/jpeg",
      },
      media: {
        mimeType: "image/jpeg",
        body: Readable.from(file.buffer),
      },
      fields: "id, name, mimeType, size, parents, webViewLink",
    })
  );
  return response.data;
}

/** Id thư mục con (tự tạo lần đầu) trong thư mục album — có cache. */
async function getAlbumSubfolderId(photographerId, albumFolderId, name) {
  const key = `${albumFolderId}/${name}`;
  if (!subfolderCache.has(key)) {
    const pending = getDriveForPhotographer(photographerId).then(async ({ drive }) => {
      const folder = await findOrCreateFolder(drive, name, albumFolderId);
      return folder.id;
    });
    subfolderCache.set(key, pending);
    pending.catch(() => {
      if (subfolderCache.get(key) === pending) subfolderCache.delete(key);
    });
  }
  return subfolderCache.get(key);
}

function forgetAlbumSubfolder(albumFolderId, name) {
  subfolderCache.delete(`${albumFolderId}/${name}`);
}

/**
 * Upload thumbnail của 1 ảnh vào thư mục "_thumbnails" của album (tự tạo lần đầu). Thư mục bị
 * xoá tay trên Drive thì tạo lại và thử thêm 1 lần.
 */
async function uploadThumbnailJpeg(photographerId, albumFolderId, file) {
  for (let attempt = 1; ; attempt += 1) {
    const folderId = await getAlbumSubfolderId(photographerId, albumFolderId, THUMBNAILS_FOLDER_NAME);
    try {
      return await uploadJpeg(photographerId, folderId, file);
    } catch (error) {
      forgetAlbumSubfolder(albumFolderId, THUMBNAILS_FOLDER_NAME);
      if (error.code !== 404 || attempt >= 2) throw error;
    }
  }
}

/** Metadata file Drive — dùng khi import ảnh PTG chọn qua Google Picker. */
async function getFileMetadata(photographerId, fileId) {
  const { drive } = await getDriveForPhotographer(photographerId);
  const response = await withDriveRetry(() =>
    drive.files.get({
      fileId,
      fields:
        "id, name, mimeType, size, sha256Checksum, md5Checksum, trashed, imageMediaMetadata(time, cameraMake, cameraModel, lens, focalLength, aperture, exposureTime, isoSpeed, width, height)",
    })
  );
  return response.data;
}

// --- Sprint 3: upload RESUMABLE (file gốc lớn) ---
// Giao thức: https://developers.google.com/drive/api/guides/manage-uploads#resumable
// 1) POST tạo phiên -> header Location là "session URI" (tự mang quyền, sống ~1 tuần).
// 2) PUT từng chunk (bội số 256 KiB, trừ chunk cuối) kèm Content-Range. Drive trả 308 + Range
//    "bytes=0-N" (đã nhận tới N) hoặc 200/201 + metadata file khi đủ.
// 3) Hỏi trạng thái: PUT rỗng với "Content-Range: bytes */TOTAL".
// Dùng fetch (redirect: "manual") thay cho gaxios vì 308 ở đây KHÔNG phải redirect.

/** Số byte Drive đã nhận từ header Range ("bytes=0-1048575" -> 1048576). */
function committedBytesFromRange(rangeHeader) {
  const match = /bytes=0-(\d+)/.exec(rangeHeader ?? "");
  return match ? Number(match[1]) + 1 : 0;
}

async function createResumableSession(photographerId, { folderId, name, mimeType, sizeBytes }) {
  return withDriveRetry(async () => {
    const { token } = await getAccessToken(photographerId);
    const response = await resumableFetch(`${DRIVE_UPLOAD_URL}?uploadType=resumable&fields=id,name,size`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": mimeType,
        "X-Upload-Content-Length": String(sizeBytes),
      },
      body: JSON.stringify({ name, parents: [folderId] }),
    });
    if (!response.ok) throw await resumableHttpError(response);
    await response.body?.cancel();
    const sessionUri = response.headers.get("location");
    if (!sessionUri) throw driveHttpError(502, "Drive không trả session URI", response.headers);
    return sessionUri;
  });
}

async function resumableHttpError(response) {
  const body = await response.text().catch(() => "");
  return driveHttpError(response.status, body, response.headers);
}

async function readResumableResponse(response) {
  if (response.status === 308) {
    await response.body?.cancel();
    return { done: false, receivedBytes: committedBytesFromRange(response.headers.get("range")) };
  }
  if (response.status === 200 || response.status === 201) {
    const file = await response.json().catch(() => null);
    if (!file?.id) throw driveHttpError(502, "Drive không trả metadata file", response.headers);
    return { done: true, file };
  }
  throw await resumableHttpError(response);
}

async function resumableFetch(url, options) {
  try {
    return await fetch(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    error.isDriveError = true;
    throw error;
  }
}

/** Gửi 1 chunk [start, start + buffer.length) của file tổng totalBytes. */
async function putResumableChunk(sessionUri, buffer, start, totalBytes) {
  const end = start + buffer.length - 1;
  let needsStatusCheck = false;
  return withDriveRetry(async () => {
    if (needsStatusCheck) {
      // An unsuccessful response can still mean Drive committed some or all of the chunk.
      const status = await readResumableStatus(sessionUri, totalBytes);
      if (status.done || status.receivedBytes !== start) return status;
    }
    try {
      return await readResumableResponse(await resumableFetch(sessionUri, {
        method: "PUT",
        headers: {
          "Content-Length": String(buffer.length),
          "Content-Range": `bytes ${start}-${end}/${totalBytes}`,
        },
        body: buffer,
      }));
    } catch (error) {
      needsStatusCheck = classifyDriveError(error)?.retryable === true;
      throw error;
    }
  });
}

async function readResumableStatus(sessionUri, totalBytes) {
  return readResumableResponse(await resumableFetch(sessionUri, {
    method: "PUT",
    headers: { "Content-Length": "0", "Content-Range": `bytes */${totalBytes}` },
  }));
}

/** Drive đã nhận bao nhiêu byte của phiên (để tiếp tục sau khi rớt mạng/tải lại trang). */
async function queryResumableStatus(sessionUri, totalBytes) {
  return withDriveRetry(() => readResumableStatus(sessionUri, totalBytes));
}

async function abortResumableSession(sessionUri) {
  await resumableFetch(sessionUri, { method: "DELETE" }).then((response) => response.body?.cancel()).catch(() => {});
}

async function renameFile(photographerId, fileId, name) {
  const { drive } = await getDriveForPhotographer(photographerId);
  await withDriveRetry(() => drive.files.update({
    fileId,
    requestBody: { name },
    fields: "id",
  }));
}

async function deleteFile(photographerId, fileId) {
  const { drive } = await getDriveForPhotographer(photographerId);
  await withDriveRetry(() => drive.files.delete({ fileId }));
}

// Bước 4.2 — PTG upload lại 1 file .zip đã hậu kỳ (retouch xong, tự đóng gói ở Lightroom),
// lưu vào đúng folder Drive của album. Khác uploadJpeg() ở mimeType/tên file tùy ý thay vì
// luôn ép .jpg.
async function uploadZipFile(photographerId, folderId, file, { signal } = {}) {
  const { drive } = await getDriveForPhotographer(photographerId);
  const body = createReadStream(file.path);
  const fileError = new AbortController();
  body.once("error", (error) => fileError.abort(error));
  const requestSignal = signal ? AbortSignal.any([signal, fileError.signal]) : fileError.signal;
  try {
    const response = await drive.files.create({
      requestBody: {
        name: file.originalname,
        parents: [folderId],
        mimeType: "application/zip",
      },
      media: { mimeType: "application/zip", body },
      fields: "id, name, mimeType, size, parents, webViewLink",
    }, { signal: requestSignal, retry: false });
    return response.data;
  } finally {
    body.destroy();
  }
}

async function downloadFileStream(photographerId, fileId, { signal } = {}) {
  const { drive } = await getDriveForPhotographer(photographerId);
  // Chỉ thử lại việc MỞ stream; stream đứt giữa chừng thì người gọi tự xử lý.
  const response = await withDriveRetry(() =>
    drive.files.get({ fileId, alt: "media" }, { responseType: "stream", signal }),
    { signal }
  );
  return response.data;
}

async function downloadFileBuffer(photographerId, fileId) {
  const { drive } = await getDriveForPhotographer(photographerId);
  const response = await withDriveRetry(() =>
    drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" })
  );
  return Buffer.from(response.data);
}

module.exports = {
  ORIGINALS_FOLDER_NAME,
  getAccessToken,
  getStorageQuota,
  getAlbumSubfolderId,
  forgetAlbumSubfolder,
  getFileMetadata,
  createResumableSession,
  putResumableChunk,
  queryResumableStatus,
  abortResumableSession,
  committedBytesFromRange,
  checkPhotographerDrive,
  setupPhotographerDrive,
  createAlbumFolder,
  deleteFolder,
  uploadJpeg,
  uploadThumbnailJpeg,
  uploadZipFile,
  renameFile,
  deleteFile,
  downloadFileStream,
  downloadFileBuffer,
};