-- Sprint 5 – Post-production.
-- 1) photo_versions: mỗi ảnh gốc có nhiều phiên bản hậu kỳ (v1, v2...). Mỗi phiên bản lưu file
--    chỉnh sửa đầy đủ + preview (~2000px) + thumbnail trên Drive (thư mục con "_versions"),
--    ghi ai nộp (PTG / editor), ghép với ảnh gốc bằng cách nào, trạng thái khách duyệt.
-- 2) edit_tasks: giao việc hậu kỳ cho editor — danh sách ảnh, hạn, hướng dẫn; editor làm qua
--    link riêng (token hash + mã hoá như link mời khách), không cần tài khoản.
-- 3) version_reviews: khách duyệt / yêu cầu sửa tiếp từng phiên bản (kèm ghi chú).
-- 4) deliveries: mỗi lần bàn giao chốt bản final cho từng ảnh (photos.final_version_id) — lịch
--    sử bàn giao + delivery_downloads ghi lại các lượt khách tải ảnh hoàn thiện.
BEGIN;

CREATE TABLE IF NOT EXISTS edit_tasks (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id          UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    title             TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
    assignee_name     TEXT NOT NULL CHECK (char_length(btrim(assignee_name)) BETWEEN 1 AND 120),
    assignee_contact  TEXT CHECK (assignee_contact IS NULL OR char_length(assignee_contact) <= 160),
    instructions      TEXT CHECK (instructions IS NULL OR char_length(instructions) <= 4000),
    due_at            TIMESTAMPTZ,
    status            TEXT NOT NULL DEFAULT 'todo'
                      CHECK (status IN ('todo', 'in_progress', 'review', 'done', 'cancelled')),
    token_hash        TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    token_encrypted   TEXT NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_edit_tasks_album ON edit_tasks (album_id);

CREATE TABLE IF NOT EXISTS edit_task_photos (
    task_id   UUID NOT NULL REFERENCES edit_tasks(id) ON DELETE CASCADE,
    photo_id  UUID NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    added_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (task_id, photo_id)
);
CREATE INDEX IF NOT EXISTS idx_edit_task_photos_photo ON edit_task_photos (photo_id);

CREATE TABLE IF NOT EXISTS photo_versions (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    photo_id                 UUID NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    version_number           INTEGER NOT NULL CHECK (version_number > 0),
    drive_file_id            TEXT NOT NULL,
    preview_drive_file_id    TEXT,
    thumbnail_drive_file_id  TEXT,
    filename                 TEXT NOT NULL CHECK (char_length(filename) <= 255),
    size_bytes               BIGINT,
    width                    INTEGER,
    height                   INTEGER,
    checksum                 TEXT CHECK (checksum IS NULL OR checksum ~ '^[0-9a-f]{64}$'),
    note                     TEXT CHECK (note IS NULL OR char_length(note) <= 2000),
    task_id                  UUID REFERENCES edit_tasks(id) ON DELETE SET NULL,
    uploaded_by              TEXT NOT NULL CHECK (uploaded_by IN ('photographer', 'editor')),
    uploader_name            TEXT,
    match_method             TEXT CHECK (match_method IN ('manual', 'filename', 'capture_time')),
    review_status            TEXT NOT NULL DEFAULT 'pending'
                             CHECK (review_status IN ('pending', 'approved', 'changes_requested')),
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (photo_id, version_number)
);
CREATE INDEX IF NOT EXISTS idx_photo_versions_task ON photo_versions (task_id) WHERE task_id IS NOT NULL;
-- Nộp lại đúng file đã nộp (trình duyệt thử lại) -> không tạo phiên bản trùng.
CREATE UNIQUE INDEX IF NOT EXISTS idx_photo_versions_checksum
    ON photo_versions (photo_id, checksum) WHERE checksum IS NOT NULL;

CREATE TABLE IF NOT EXISTS version_reviews (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    version_id  UUID NOT NULL REFERENCES photo_versions(id) ON DELETE CASCADE,
    client_id   UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    decision    TEXT NOT NULL CHECK (decision IN ('approved', 'changes_requested')),
    comment     TEXT CHECK (comment IS NULL OR char_length(comment) <= 2000),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_version_reviews_version ON version_reviews (version_id, created_at);

ALTER TABLE photos
    ADD COLUMN IF NOT EXISTS final_version_id UUID REFERENCES photo_versions(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS deliveries (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id     UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    title        TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
    note         TEXT CHECK (note IS NULL OR char_length(note) <= 2000),
    photo_count  INTEGER NOT NULL DEFAULT 0,
    total_bytes  BIGINT NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_deliveries_album ON deliveries (album_id, created_at DESC);

CREATE TABLE IF NOT EXISTS delivery_items (
    delivery_id  UUID NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    photo_id     UUID NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    version_id   UUID REFERENCES photo_versions(id) ON DELETE SET NULL,
    PRIMARY KEY (delivery_id, photo_id)
);

CREATE TABLE IF NOT EXISTS delivery_downloads (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id     UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    delivery_id  UUID REFERENCES deliveries(id) ON DELETE SET NULL,
    client_id    UUID REFERENCES clients(id) ON DELETE SET NULL,
    client_name  TEXT,
    kind         TEXT NOT NULL CHECK (kind IN ('zip', 'photo')),
    photo_count  INTEGER NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_delivery_downloads_album ON delivery_downloads (album_id, created_at DESC);

COMMIT;
