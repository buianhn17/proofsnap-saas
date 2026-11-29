-- Sprint 3 – Storage & Upload.
-- 1) Chính sách lưu trữ theo album (storage_policy): preview + thumbnail LUÔN lưu trên Drive;
--    tuỳ album lưu thêm file gốc JPG và/hoặc RAW vào thư mục con "_originals" của album.
--    Trước Sprint 3 mọi album chỉ lưu preview — giữ nguyên làm mặc định.
-- 2) File gốc trên Drive: original_jpg_drive_file_id / raw_drive_file_id (+ tên, dung lượng).
-- 3) Nguồn ảnh: upload từ máy, import từ Google Drive (Picker) hay giải nén ZIP ở trình duyệt.
--    Ảnh import từ Drive nhớ id file nguồn — import lại cùng file không tạo ảnh thứ hai.
-- 4) upload_sessions: phiên upload RESUMABLE của Google Drive cho file gốc lớn (RAW 30-80MB):
--    trình duyệt gửi từng chunk qua BE, mất mạng/tải lại trang thì hỏi Drive đã nhận tới byte
--    nào rồi gửi tiếp — không phải gửi lại từ đầu. Phiên Drive sống ~1 tuần.
BEGIN;

ALTER TABLE albums
    ADD COLUMN IF NOT EXISTS storage_policy TEXT NOT NULL DEFAULT 'preview_only'
        CHECK (storage_policy IN ('preview_only', 'preview_jpg', 'preview_raw', 'preview_jpg_raw'));

ALTER TABLE photos
    ADD COLUMN IF NOT EXISTS original_jpg_drive_file_id TEXT,
    ADD COLUMN IF NOT EXISTS original_jpg_size_bytes    BIGINT,
    ADD COLUMN IF NOT EXISTS raw_drive_file_id          TEXT,
    ADD COLUMN IF NOT EXISTS raw_filename               TEXT,
    ADD COLUMN IF NOT EXISTS raw_size_bytes             BIGINT,
    ADD COLUMN IF NOT EXISTS import_source              TEXT NOT NULL DEFAULT 'upload'
        CHECK (import_source IN ('upload', 'drive_import', 'zip')),
    ADD COLUMN IF NOT EXISTS source_drive_file_id       TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_album_source_drive
    ON photos (album_id, source_drive_file_id) WHERE source_drive_file_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS upload_sessions (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    photographer_id   UUID NOT NULL REFERENCES photographers(id) ON DELETE CASCADE,
    album_id          UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    photo_id          UUID NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    kind              TEXT NOT NULL CHECK (kind IN ('original_jpg', 'raw')),
    filename          TEXT NOT NULL,
    mime_type         TEXT NOT NULL,
    total_bytes       BIGINT NOT NULL CHECK (total_bytes > 0),
    received_bytes    BIGINT NOT NULL DEFAULT 0 CHECK (received_bytes >= 0),
    drive_session_uri TEXT NOT NULL,
    drive_file_id     TEXT,
    status            TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'completed', 'aborted')),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Drive giữ phiên resumable khoảng 1 tuần; hết hạn thì tạo phiên mới.
    expires_at        TIMESTAMPTZ NOT NULL DEFAULT now() + interval '6 days'
);
-- Mỗi (ảnh, loại file gốc) chỉ có 1 phiên đang chạy — trình duyệt tải lại trang thì tiếp tục
-- đúng phiên đó.
CREATE UNIQUE INDEX IF NOT EXISTS idx_upload_sessions_active
    ON upload_sessions (photo_id, kind) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_upload_sessions_photographer ON upload_sessions (photographer_id);

COMMIT;
