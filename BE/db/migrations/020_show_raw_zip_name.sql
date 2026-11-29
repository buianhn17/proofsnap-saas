-- Bàn giao Ekip – mẫu tên file nén RAW do Studio cấu hình cho từng show.
-- Sau khi lọc ảnh, trình duyệt của thợ tự đóng gói RAW còn giữ thành 1 file .zip (JPG để nguyên
-- folder). Tên file dựng từ mẫu này với các biến {ngay} {tho} {vai_tro} {so_file} {lop}
-- {truong} {ma_show} (studioShowRules.js). NULL = dùng mẫu mặc định của hệ thống.
BEGIN;

ALTER TABLE studio_shows
    ADD COLUMN IF NOT EXISTS raw_zip_name_template TEXT
        CHECK (raw_zip_name_template IS NULL OR char_length(raw_zip_name_template) BETWEEN 1 AND 160);

COMMIT;
