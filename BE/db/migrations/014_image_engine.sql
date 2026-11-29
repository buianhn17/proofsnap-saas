-- Sprint 1 – Image Engine.
-- 1) Original / preview / thumbnail tách riêng:
--    - original: file RAW/JPG gốc VẪN Ở MÁY PTG (không upload — 30-80MB/ảnh RAW), chỉ lưu
--      tên, định dạng, dung lượng và checksum SHA-256 để nhận diện đúng file gốc về sau.
--    - preview: JPG đã nén theo preset album, trên Drive (drive_file_id, như trước).
--    - thumbnail: JPG ~480px, file riêng trong thư mục con "_thumbnails" của album trên Drive
--      — lưới ảnh không phải tải bản preview vài MB về server để thu nhỏ lại.
-- 2) Chống trùng: cùng checksum trong 1 album = cùng 1 file gốc -> không tạo ảnh thứ hai.
--    Trùng tên file (2 máy ảnh cùng đánh số IMG_0001) -> stored_base_filename có hậu tố " (2)".
-- 3) EXIF + đồng bộ nhiều máy ảnh: lưu máy ảnh/ống kính/thông số chụp; exif_captured_at là giờ
--    gốc của máy, captured_at = exif_captured_at + camera_time_offset_seconds (giờ đã đồng bộ).
BEGIN;

ALTER TABLE photos
    ADD COLUMN IF NOT EXISTS original_filename          TEXT,
    ADD COLUMN IF NOT EXISTS original_format            TEXT,
    ADD COLUMN IF NOT EXISTS original_size_bytes        BIGINT,
    ADD COLUMN IF NOT EXISTS original_checksum          TEXT
        CHECK (original_checksum ~ '^[0-9a-f]{64}$'),
    ADD COLUMN IF NOT EXISTS source_kind                TEXT
        CHECK (source_kind IN ('jpeg', 'raw_preview', 'raw_decoded')),
    ADD COLUMN IF NOT EXISTS stored_base_filename       TEXT,
    ADD COLUMN IF NOT EXISTS thumbnail_drive_file_id    TEXT,
    ADD COLUMN IF NOT EXISTS exif_captured_at           TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS camera_time_offset_seconds INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS camera_make                TEXT,
    ADD COLUMN IF NOT EXISTS camera_model               TEXT,
    ADD COLUMN IF NOT EXISTS camera_serial              TEXT,
    ADD COLUMN IF NOT EXISTS lens_model                 TEXT,
    ADD COLUMN IF NOT EXISTS focal_length_mm            REAL,
    ADD COLUMN IF NOT EXISTS f_number                   REAL,
    ADD COLUMN IF NOT EXISTS exposure_time_s            REAL,
    ADD COLUMN IF NOT EXISTS iso                        INTEGER;

-- Khoá nhóm "cùng 1 thân máy" để chỉnh lệch giờ: hãng | model | số serial (thiếu tag nào thì rỗng).
ALTER TABLE photos
    ADD COLUMN IF NOT EXISTS camera_key TEXT GENERATED ALWAYS AS (
        COALESCE(camera_make, '') || '|' || COALESCE(camera_model, '') || '|' || COALESCE(camera_serial, '')
    ) STORED;

-- Ảnh upload trước migration: giờ chụp hiện có chính là giờ EXIF gốc (chưa từng chỉnh lệch).
UPDATE photos SET exif_captured_at = captured_at
WHERE exif_captured_at IS NULL AND captured_at IS NOT NULL;

-- Reserve each distinct legacy name before assigning suffixes to collisions.
WITH first_names AS (
    SELECT DISTINCT ON (album_id, lower(original_base_filename)) id, original_base_filename
    FROM photos p
    WHERE stored_base_filename IS NULL
      AND NOT EXISTS (
          SELECT 1 FROM photos used WHERE used.album_id = p.album_id
            AND lower(used.stored_base_filename) = lower(p.original_base_filename)
      )
    ORDER BY album_id, lower(original_base_filename), created_at, id
)
UPDATE photos p SET stored_base_filename = first_names.original_base_filename
FROM first_names WHERE p.id = first_names.id;

CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_album_stored_name
    ON photos (album_id, lower(stored_base_filename)) WHERE stored_base_filename IS NOT NULL;

DO $$
DECLARE
    photo RECORD;
    suffix INTEGER;
    candidate TEXT;
BEGIN
    FOR photo IN
        SELECT id, album_id, original_base_filename FROM photos
        WHERE stored_base_filename IS NULL AND original_base_filename IS NOT NULL
        ORDER BY album_id, created_at, id
    LOOP
        suffix := 2;
        LOOP
            candidate := photo.original_base_filename || ' (' || suffix || ')';
            EXIT WHEN NOT EXISTS (
                SELECT 1 FROM photos
                WHERE album_id = photo.album_id AND lower(stored_base_filename) = lower(candidate)
            );
            suffix := suffix + 1;
        END LOOP;
        UPDATE photos SET stored_base_filename = candidate WHERE id = photo.id;
    END LOOP;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_album_checksum
    ON photos (album_id, original_checksum) WHERE original_checksum IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_photos_album_camera ON photos (album_id, camera_key);

COMMIT;
