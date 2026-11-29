-- ============================================================
-- LENSPROOF SAAS — DATABASE SCHEMA (PostgreSQL 15+)
-- Yêu cầu extension: pgvector (cho AI Face Search), pgcrypto (gen_random_uuid)
-- ============================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

-- ------------------------------------------------------------
-- 1. NHIẾP ẢNH GIA
-- ------------------------------------------------------------
CREATE TABLE photographers (
    id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    google_id                       TEXT UNIQUE NOT NULL,
    email                           TEXT UNIQUE NOT NULL,
    display_name                    TEXT,
    drive_root_folder_id            TEXT,               -- folder gốc trên Drive PTG chứa các album
    oauth_refresh_token_encrypted   TEXT NOT NULL,       -- PHẢI mã hóa (AES) trước khi lưu, không lưu plaintext
    -- Sprint 4 (migration 016): custom branding trên Client Portal
    brand_name            TEXT CHECK (brand_name IS NULL OR char_length(brand_name) <= 80),
    brand_accent_color    TEXT CHECK (brand_accent_color IS NULL OR brand_accent_color ~ '^#[0-9a-fA-F]{6}$'),
    brand_logo            BYTEA,
    brand_logo_mime       TEXT CHECK (brand_logo_mime IS NULL OR brand_logo_mime IN ('image/png', 'image/jpeg', 'image/webp')),
    brand_website         TEXT CHECK (brand_website IS NULL OR char_length(brand_website) <= 200),
    brand_contact_phone   TEXT CHECK (brand_contact_phone IS NULL OR char_length(brand_contact_phone) <= 25),
    brand_welcome_message TEXT CHECK (brand_welcome_message IS NULL OR char_length(brand_welcome_message) <= 1000),
    brand_hide_platform   BOOLEAN NOT NULL DEFAULT false,
    brand_updated_at      TIMESTAMPTZ,
    created_at                      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------
-- 2. PRESET NÉN ẢNH (4 mức cố định toàn hệ thống — mục 3.1.1 & 5.1)
--    Tách bảng riêng thay vì hard-code để tương thích hướng phát triển 9.2
--    (cho phép PTG tự tùy chỉnh preset trong tương lai) mà không đổi schema.
-- ------------------------------------------------------------
CREATE TABLE compression_presets (
    id                SMALLSERIAL PRIMARY KEY,
    code              TEXT UNIQUE NOT NULL,              -- 'excellent' | 'good' | 'medium' | 'saver'
    label_vi          TEXT NOT NULL,                     -- 'Xuất sắc' | 'Tốt' | 'Trung bình' | 'Tiết kiệm'
    jpeg_quality      SMALLINT NOT NULL CHECK (jpeg_quality BETWEEN 1 AND 100),
    max_long_edge_px  INTEGER NOT NULL,
    is_system_default BOOLEAN NOT NULL DEFAULT true       -- false nếu sau này là preset PTG tự tạo
);

INSERT INTO compression_presets (code, label_vi, jpeg_quality, max_long_edge_px) VALUES
    ('excellent', 'Xuất sắc',    92, 3840),
    ('good',      'Tốt',         85, 2560),
    ('medium',    'Trung bình',  75, 1920),
    ('saver',     'Tiết kiệm',   60, 1280);
    -- Số liệu jpeg_quality/max_long_edge_px ở trên là giá trị đề xuất mẫu,
    -- cần bạn chốt lại con số thật trước khi build.

-- ------------------------------------------------------------
-- 3. ALBUM
-- ------------------------------------------------------------
CREATE TABLE albums (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    photographer_id           UUID NOT NULL REFERENCES photographers(id) ON DELETE CASCADE,
    name                      TEXT NOT NULL,
    drive_folder_id           TEXT NOT NULL,             -- folder trên Drive PTG chứa JPG sạch (không watermark)
    pin_enabled                BOOLEAN NOT NULL DEFAULT true,   -- PTG tự chọn có yêu cầu PIN hay không
    pin_hash                  TEXT,                       -- bcrypt/argon2 hash; NULL khi pin_enabled = false. KHÔNG bao giờ lưu PIN plaintext
    max_selectable_photos     INTEGER,                    -- NULL = không giới hạn
    selection_deadline        TIMESTAMPTZ,
    is_locked                 BOOLEAN NOT NULL DEFAULT false,  -- true khi hết hạn hoặc PTG khóa tay
    watermark_enabled         BOOLEAN NOT NULL DEFAULT true,    -- PTG tự chọn có in watermark động hay không
    compression_preset_id     SMALLINT NOT NULL REFERENCES compression_presets(id),
    download_zip_unlocked     BOOLEAN NOT NULL DEFAULT false,  -- PTG mở khóa cho khách tải ZIP hoàn thiện
    zip_drive_file_id         TEXT,                       -- file .zip PTG generate sau hậu kỳ, lưu trên Drive
    is_minor_album            BOOLEAN NOT NULL DEFAULT false,  -- PTG đánh dấu lúc tạo album (VD: kỷ yếu học sinh);
                                                                -- áp dụng mặc định cho mọi client trong album,
                                                                -- xem thêm ghi chú tại clients.is_minor_flagged
    status                    TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
    -- Sprint 3 (migration 015): ngoài preview + thumbnail, lưu thêm file gốc JPG/RAW lên Drive
    storage_policy            TEXT NOT NULL DEFAULT 'preview_only'
                              CHECK (storage_policy IN ('preview_only','preview_jpg','preview_raw','preview_jpg_raw')),
    -- Sprint 4 (migration 016): loại album + quyền khách, chọn ảnh cá nhân/nhóm, lời chào
    album_type                TEXT NOT NULL DEFAULT 'proofing' CHECK (album_type IN ('proofing','delivery','event')),
    client_permissions        JSONB NOT NULL DEFAULT '{}'::jsonb,
    selection_mode            TEXT NOT NULL DEFAULT 'individual' CHECK (selection_mode IN ('individual','group')),
    welcome_message           TEXT CHECK (welcome_message IS NULL OR char_length(welcome_message) <= 1000),
    created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT chk_pin_consistency CHECK (
        (pin_enabled = true  AND pin_hash IS NOT NULL) OR
        (pin_enabled = false AND pin_hash IS NULL)
    )
);
CREATE INDEX idx_albums_photographer ON albums(photographer_id);
CREATE INDEX idx_albums_deadline ON albums(selection_deadline) WHERE is_locked = false;

-- ------------------------------------------------------------
-- 4. SCENE (gom nhóm theo buổi chụp — EXIF timestamp + histogram, mục 6.1)
-- ------------------------------------------------------------
CREATE TABLE scenes (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id    UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    label       TEXT,                -- auto "Buổi 1" hoặc PTG đổi tên
    started_at  TIMESTAMPTZ,
    ended_at    TIMESTAMPTZ,
    sort_order  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_scenes_album ON scenes(album_id);

-- ------------------------------------------------------------
-- 5. BURST CLUSTER (gom cụm ảnh trùng lặp — perceptual hashing, mục 6.1)
--    Circular FK với photos -> tạo bảng trước, gắn FK best_photo_id sau khi có bảng photos.
-- ------------------------------------------------------------
CREATE TABLE burst_clusters (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scene_id      UUID REFERENCES scenes(id) ON DELETE SET NULL,
    best_photo_id UUID  -- FK constraint thêm ở cuối file
);

-- ------------------------------------------------------------
-- 6. PHOTOS
--    QUAN TRỌNG: bảng này chỉ lưu ảnh JPG ĐÃ ĐƯỢC GIỮ LẠI sau khi lọc và ĐÃ UPLOAD lên Drive.
--    File RAW không bao giờ rời máy PTG nên KHÔNG có cột lưu trữ RAW —
--    chỉ giữ original_base_filename để đối chiếu khi PTG hậu kỳ trong Lightroom (mục 3.1.1, 5.2).
-- ------------------------------------------------------------
CREATE TABLE photos (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id               UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    scene_id               UUID REFERENCES scenes(id) ON DELETE SET NULL,
    burst_cluster_id       UUID REFERENCES burst_clusters(id) ON DELETE SET NULL,
    drive_file_id          TEXT NOT NULL,               -- id file JPG sạch trên Drive PTG
    original_base_filename TEXT NOT NULL,               -- tên gốc chung cho cặp RAW/JPG (không có đuôi mở rộng)
    width                  INTEGER,
    height                 INTEGER,
    file_size_bytes        BIGINT,
    captured_at            TIMESTAMPTZ,                 -- từ EXIF
    sharpness_score        SMALLINT CHECK (sharpness_score BETWEEN 0 AND 100),
    eye_status             TEXT CHECK (eye_status IN ('open','squint','closed')),
    culling_flag           TEXT CHECK (culling_flag IN ('green','yellow','red')),
    is_best_in_cluster     BOOLEAN NOT NULL DEFAULT false,
    -- trích embedding khuôn mặt chạy nền sau upload (migration 008)
    face_index_status      TEXT NOT NULL DEFAULT 'done'
                           CHECK (face_index_status IN ('pending','done','failed','skipped')),  -- skipped: album vị thành niên (migration 011)
    face_index_attempts    SMALLINT NOT NULL DEFAULT 0,
    client_upload_id       UUID,                        -- chống upload trùng khi trình duyệt thử lại
    -- Image Engine (migration 014): original ở máy PTG, preview + thumbnail trên Drive
    original_filename          TEXT,                    -- tên file gốc đầy đủ (IMG_0001.CR3)
    original_format            TEXT,                    -- đuôi file gốc viết thường: cr3, nef, jpg...
    original_size_bytes        BIGINT,
    original_checksum          TEXT CHECK (original_checksum ~ '^[0-9a-f]{64}$'),  -- SHA-256 file gốc
    source_kind                TEXT CHECK (source_kind IN ('jpeg', 'raw_preview', 'raw_decoded')),
    stored_base_filename       TEXT,                    -- tên duy nhất trong album: "IMG_0001 (2)" khi trùng
    thumbnail_drive_file_id    TEXT,                    -- JPG ~480px trong thư mục "_thumbnails"
    exif_captured_at           TIMESTAMPTZ,             -- giờ gốc của máy ảnh (chưa chỉnh lệch)
    camera_time_offset_seconds INTEGER NOT NULL DEFAULT 0,  -- captured_at = exif_captured_at + offset
    camera_make                TEXT,
    camera_model               TEXT,
    camera_serial              TEXT,
    lens_model                 TEXT,
    focal_length_mm            REAL,
    f_number                   REAL,
    exposure_time_s            REAL,
    iso                        INTEGER,
    camera_key                 TEXT GENERATED ALWAYS AS (
        COALESCE(camera_make, '') || '|' || COALESCE(camera_model, '') || '|' || COALESCE(camera_serial, '')
    ) STORED,
    -- Sprint 3 (migration 015): file gốc trên Drive theo storage_policy của album + nguồn ảnh
    original_jpg_drive_file_id TEXT,
    original_jpg_size_bytes    BIGINT,
    raw_drive_file_id          TEXT,
    raw_filename               TEXT,
    raw_size_bytes             BIGINT,
    import_source              TEXT NOT NULL DEFAULT 'upload'
                               CHECK (import_source IN ('upload', 'drive_import', 'zip')),
    source_drive_file_id       TEXT,                    -- file Drive gốc khi import qua Google Picker
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (album_id, drive_file_id)
);
CREATE INDEX idx_photos_album ON photos(album_id);
CREATE INDEX idx_photos_scene ON photos(scene_id);
CREATE INDEX idx_photos_cluster ON photos(burst_cluster_id);
CREATE UNIQUE INDEX idx_photos_client_upload ON photos(album_id, client_upload_id)
    WHERE client_upload_id IS NOT NULL;
CREATE INDEX idx_photos_face_index_pending ON photos(face_index_status)
    WHERE face_index_status = 'pending';
CREATE INDEX idx_photos_album_order ON photos(album_id, captured_at, original_base_filename);
CREATE UNIQUE INDEX idx_photos_album_checksum ON photos(album_id, original_checksum)
    WHERE original_checksum IS NOT NULL;
CREATE UNIQUE INDEX idx_photos_album_stored_name ON photos(album_id, lower(stored_base_filename))
    WHERE stored_base_filename IS NOT NULL;
CREATE INDEX idx_photos_album_camera ON photos(album_id, camera_key);
CREATE UNIQUE INDEX idx_photos_album_source_drive ON photos(album_id, source_drive_file_id)
    WHERE source_drive_file_id IS NOT NULL;

-- Phiên upload resumable của Google Drive cho file gốc lớn (migration 015)
CREATE TABLE upload_sessions (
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
    status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'aborted')),
    created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at        TIMESTAMPTZ NOT NULL DEFAULT now() + interval '6 days'
);
CREATE UNIQUE INDEX idx_upload_sessions_active ON upload_sessions (photo_id, kind) WHERE status = 'active';
CREATE INDEX idx_upload_sessions_photographer ON upload_sessions (photographer_id);

ALTER TABLE burst_clusters
    ADD CONSTRAINT fk_burst_best_photo
    FOREIGN KEY (best_photo_id) REFERENCES photos(id) ON DELETE SET NULL;

-- ------------------------------------------------------------
-- 7. FACE EMBEDDINGS của ảnh trong album (tính lúc PTG upload, dùng cho AI Face Search — mục 6.2)
-- ------------------------------------------------------------
CREATE TABLE photo_face_embeddings (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    photo_id    UUID NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    bbox_x      INTEGER,
    bbox_y      INTEGER,
    bbox_w      INTEGER,
    bbox_h      INTEGER,
    embedding   VECTOR(512),   -- số chiều tùy model thực tế dùng, chỉnh lại cho khớp
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_face_embedding_ann
    ON photo_face_embeddings USING hnsw (embedding vector_cosine_ops);
    -- HNSW thay vì ivfflat: recall/độ trễ tốt hơn, build được ngay cả khi bảng
    -- còn trống (ivfflat cần đủ dữ liệu mẫu mới build hiệu quả). ivfflat chỉ
    -- đáng cân nhắc nếu tốc độ ghi rất cao (>100k dòng/giờ), không phải trường
    -- hợp của LensProof (embedding chỉ ghi lúc PTG upload ảnh).

-- ------------------------------------------------------------
-- 8. TÀI KHOẢN KHÁCH HÀNG (email/mật khẩu, DÙNG CHUNG TOÀN PLATFORM —
--    một khách có thể quay lại nhiều album/nhiều PTG khác nhau bằng
--    cùng 1 tài khoản, không tạo mới theo từng link như trước).
-- ------------------------------------------------------------
CREATE TABLE client_accounts (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email                  TEXT UNIQUE NOT NULL,
    password_hash          TEXT NOT NULL,          -- bcrypt/argon2, KHÔNG bao giờ lưu plaintext
    full_name              TEXT NOT NULL,          -- dùng in watermark khi album bật watermark
    phone_number           TEXT NOT NULL,          -- dùng in watermark khi album bật watermark
    email_verified_at      TIMESTAMPTZ,            -- NULL = chưa xác thực email (khuyến nghị bắt buộc verify trước khi cho chọn ảnh)
    failed_login_attempts  SMALLINT NOT NULL DEFAULT 0,
    locked_until           TIMESTAMPTZ,            -- khóa tạm thời khi đăng nhập sai nhiều lần (chống brute-force)
    created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------
-- 9. PHIÊN ĐĂNG NHẬP (cho phép thu hồi/đăng xuất từ xa từng thiết bị)
-- ------------------------------------------------------------
CREATE TABLE client_sessions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    client_account_id   UUID NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
    session_token_hash  TEXT NOT NULL UNIQUE,   -- hash của token phiên, không lưu token gốc
    user_agent          TEXT,
    ip_address          INET,
    expires_at          TIMESTAMPTZ NOT NULL,
    revoked_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_client_sessions_account ON client_sessions(client_account_id);

-- ------------------------------------------------------------
-- 10. QUÊN MẬT KHẨU
-- ------------------------------------------------------------
CREATE TABLE client_password_reset_tokens (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    client_account_id   UUID NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
    token_hash          TEXT NOT NULL UNIQUE,
    expires_at          TIMESTAMPTZ NOT NULL,
    used_at             TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------
-- 11. CLIENTS — bản ghi "thành viên" gắn 1 client_account vào 1 album cụ thể.
--     KHÔNG tạo record này khi khách chỉ xem ảnh (browse); chỉ tạo khi khách
--     đăng nhập/đăng ký để bấm tim hoặc thêm ghi chú lần đầu trong album đó.
--     Nhờ vậy: xem ảnh luôn không rào cản, còn tim/note thì tự động gộp đúng
--     theo tài khoản dù khách đổi thiết bị (giải quyết vấn đề trùng client
--     theo cùng 1 người mà mình nêu ở tin trước).
-- ------------------------------------------------------------
-- Sprint 4 (migration 016): nhóm chọn ảnh chung + link mời cá nhân
CREATE TABLE selection_groups (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id              UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    name                  TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
    max_selectable_photos INTEGER CHECK (max_selectable_photos IS NULL OR max_selectable_photos > 0),
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX idx_selection_groups_album_name ON selection_groups (album_id, lower(name));

CREATE TABLE album_invites (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id         UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    token_hash       TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    token_encrypted  TEXT NOT NULL,
    label            TEXT NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 120),
    client_name      TEXT CHECK (client_name IS NULL OR char_length(client_name) <= 120),
    client_phone     TEXT CHECK (client_phone IS NULL OR char_length(client_phone) <= 25),
    group_id         UUID REFERENCES selection_groups(id) ON DELETE SET NULL,
    permissions      JSONB NOT NULL DEFAULT '{}'::jsonb,
    expires_at       TIMESTAMPTZ,
    max_uses         INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
    use_count        INTEGER NOT NULL DEFAULT 0,
    revoked_at       TIMESTAMPTZ,
    last_used_at     TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_album_invites_album ON album_invites (album_id);

CREATE TABLE clients (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id                 UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    client_account_id        UUID NOT NULL REFERENCES client_accounts(id) ON DELETE CASCADE,
    group_id                 UUID REFERENCES selection_groups(id) ON DELETE SET NULL,  -- migration 016
    invite_id                UUID REFERENCES album_invites(id) ON DELETE SET NULL,     -- migration 016
    face_search_consent_at   TIMESTAMPTZ,               -- BẮT BUỘC not null trước khi cho phép AI Face Search, riêng theo từng album
    is_minor_flagged         BOOLEAN,                    -- override cho riêng client này; NULL = dùng theo
                                                            -- albums.is_minor_album (mặc định). Chỉ set giá trị
                                                            -- khác NULL khi PTG cần ngoại lệ (VD: phụ huynh/giáo
                                                            -- viên cũng có mặt trong album kỷ yếu, không phải học sinh)
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (album_id, client_account_id)
);
CREATE INDEX idx_clients_album ON clients(album_id);
CREATE INDEX idx_clients_account ON clients(client_account_id);
CREATE INDEX idx_clients_group ON clients (group_id) WHERE group_id IS NOT NULL;
-- Tên/SĐT hiển thị trên watermark lấy qua JOIN clients -> client_accounts,
-- không duplicate ở bảng này nữa (tránh 2 nguồn sự thật lệch nhau).
-- Lưu ý pháp lý (mục 6.2, 9.1): mọi lệnh gọi AI Face Search phải kiểm tra
-- face_search_consent_at IS NOT NULL trước khi xử lý. Trạng thái vị thành niên
-- hiệu lực (effective) của 1 client = albums.is_minor_album OR
-- clients.is_minor_flagged = true (L9: cờ album là tuyệt đối, khách tự khai "Trên 18"
-- không mở lại được album đã đánh dấu). Nếu trạng thái hiệu lực = true,
-- cần luồng đồng ý chặt hơn (ví dụ xác nhận qua PTG/phụ huynh) — quy trình cụ
-- thể (ai xác nhận, lưu bằng chứng đồng ý ra sao) CHƯA được đặc tả, cần bạn
-- chốt trước khi build tính năng AI Face Search cho album loại này.

-- ------------------------------------------------------------
-- 12. LOG TRA CỨU AI FACE SEARCH — KHÔNG lưu embedding ảnh selfie của khách
--     để tối thiểu hóa việc lưu trữ dữ liệu sinh trắc học nhạy cảm, chỉ log số liệu.
-- ------------------------------------------------------------
CREATE TABLE client_selfie_searches (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    client_id             UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    searched_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    matched_photo_count   INTEGER
);

-- ------------------------------------------------------------
-- 13. SELECTIONS (thả tim chọn ảnh)
-- ------------------------------------------------------------
CREATE TABLE selections (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    client_id    UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    photo_id     UUID NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    selected_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (client_id, photo_id)
);
CREATE INDEX idx_selections_photo ON selections(photo_id);

-- ------------------------------------------------------------
-- 14. ANNOTATIONS (ghi chú khoanh vùng chỉnh sửa chi tiết)
-- ------------------------------------------------------------
CREATE TABLE annotations (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    photo_id      UUID NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    client_id     UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    pos_x_pct     NUMERIC(5,2) NOT NULL CHECK (pos_x_pct BETWEEN 0 AND 100), -- % theo chiều rộng ảnh, tâm bounding-box của nét vẽ
    pos_y_pct     NUMERIC(5,2) NOT NULL CHECK (pos_y_pct BETWEEN 0 AND 100),
    path_pct      JSONB,          -- mảng điểm [{"x":.., "y":..}] (0-100) khách vẽ tự do trên ảnh; NULL = chỉ 1 điểm (dùng pos_x_pct/pos_y_pct)
    note_text     TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_annotations_photo ON annotations(photo_id);

-- ------------------------------------------------------------
-- 15. XÁC NHẬN HOÀN TẤT CHỌN ẢNH CỦA TỪNG KHÁCH
-- ------------------------------------------------------------
CREATE TABLE album_client_completions (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    client_id      UUID NOT NULL UNIQUE REFERENCES clients(id) ON DELETE CASCADE,
    completed_at   TIMESTAMPTZ,
    auto_locked    BOOLEAN NOT NULL DEFAULT false  -- true nếu bị hệ thống tự khóa do hết hạn
);

-- ------------------------------------------------------------
-- 16. XUẤT CHUỖI TÊN FILE CHO LIGHTROOM/PHOTOSHOP (mục 3.1.1, 5.2)
-- ------------------------------------------------------------
CREATE TABLE filename_exports (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id       UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    generated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    filename_list  TEXT[] NOT NULL  -- danh sách original_base_filename được chọn tại thời điểm export
);

-- ------------------------------------------------------------
-- 17. CAPTION TIẾP THỊ (Gemini API — mục 3.1.3)
-- ------------------------------------------------------------
CREATE TABLE marketing_captions (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id     UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    platform     TEXT CHECK (platform IN ('facebook','instagram','threads')),
    content      TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------
-- 18. SHOW KỶ YẾU & BÀN GIAO EKIP (migration 009, 010)
--     Chủ Studio tạo show cho 1 lớp, thợ ảnh/thợ quay vào bằng invite_code
--     rồi nộp link Drive bàn giao. Hạn = shoot_end_time + 24h.
-- ------------------------------------------------------------
CREATE TABLE studio_shows (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    studio_user_id  UUID NOT NULL REFERENCES photographers(id) ON DELETE CASCADE,
    invite_code     TEXT NOT NULL UNIQUE,
    shoot_date      DATE NOT NULL,
    shoot_end_time  TIMESTAMPTZ NOT NULL,               -- mốc tính hạn bàn giao 24h
    class_name      TEXT NOT NULL CHECK (char_length(class_name) BETWEEN 1 AND 40),
    school_name     TEXT NOT NULL CHECK (char_length(school_name) BETWEEN 1 AND 160),
    status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'archived')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_studio_shows_owner ON studio_shows (studio_user_id, shoot_date DESC);

-- Thành viên show: thợ chụp/quay ('crew') hoặc hậu kỳ ('editor') — vào bằng cùng invite_code.
CREATE TABLE show_members (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    show_id    UUID NOT NULL REFERENCES studio_shows(id) ON DELETE CASCADE,
    user_id    UUID NOT NULL REFERENCES photographers(id) ON DELETE CASCADE,
    role_type  TEXT NOT NULL DEFAULT 'crew' CHECK (role_type IN ('crew', 'editor')),
    joined_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_show_members_show_user UNIQUE (show_id, user_id)
);
CREATE INDEX idx_show_members_user ON show_members (user_id);

CREATE TABLE show_submissions (
    id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    show_id                UUID NOT NULL REFERENCES studio_shows(id) ON DELETE CASCADE,
    crew_user_id           UUID NOT NULL REFERENCES photographers(id) ON DELETE CASCADE,
    crew_name              TEXT NOT NULL CHECK (char_length(crew_name) BETWEEN 1 AND 80),
    -- photo/video: thợ nộp file gốc · retouch: editor nộp ảnh đã hậu kỳ (migration 010)
    crew_type              TEXT NOT NULL CHECK (crew_type IN ('photo', 'video', 'retouch')),
    role_position          TEXT NOT NULL CHECK (char_length(role_position) BETWEEN 1 AND 40),
    formatted_folder_name  TEXT NOT NULL,
    drive_url              TEXT NOT NULL,
    total_files            INTEGER NOT NULL CHECK (total_files > 0),   -- số ảnh / số clip / số ảnh đã chỉnh
    raw_count              INTEGER NOT NULL DEFAULT 0 CHECK (raw_count >= 0),
    jpg_count              INTEGER NOT NULL DEFAULT 0 CHECK (jpg_count >= 0),
    video_count            INTEGER NOT NULL DEFAULT 0 CHECK (video_count >= 0),
    -- { closed_eyes, blurry, overexposed, failed_fireworks }: số ảnh lỗi thợ đã lọc bỏ
    culled_stats           JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(culled_stats) = 'object'),
    has_valid_structure    BOOLEAN NOT NULL,             -- ảnh: 01 folder RAW nén + 01 folder JPG; quay: folder footage gốc
    backup_committed_45d   BOOLEAN NOT NULL,
    is_on_time_24h         BOOLEAN,                      -- submitted_at <= shoot_end_time + 24h; NULL với 'retouch'
    status                 TEXT NOT NULL DEFAULT 'submitted'
                           CHECK (status IN ('submitted', 'approved', 'rejected')),
    studio_note            TEXT CHECK (studio_note IS NULL OR char_length(studio_note) <= 1000),
    submitted_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    reviewed_at            TIMESTAMPTZ,
    CONSTRAINT uq_show_submission_role UNIQUE (show_id, crew_user_id, role_position),
    CONSTRAINT fk_show_submission_member FOREIGN KEY (show_id, crew_user_id)
        REFERENCES show_members (show_id, user_id) ON DELETE CASCADE,
    CONSTRAINT chk_rejected_has_note CHECK (
        status <> 'rejected' OR (studio_note IS NOT NULL AND btrim(studio_note) <> '')
    ),
    CONSTRAINT chk_on_time_only_for_raw CHECK ((crew_type = 'retouch') = (is_on_time_24h IS NULL)),
    CONSTRAINT chk_backup_required_for_raw CHECK (crew_type = 'retouch' OR backup_committed_45d = true)
);
CREATE INDEX idx_show_submissions_show ON show_submissions (show_id, crew_type, submitted_at);
CREATE INDEX idx_show_submissions_crew ON show_submissions (crew_user_id);

-- ------------------------------------------------------------
-- Sprint 5 (migration 017): hậu kỳ — phiên bản ảnh, giao việc editor, khách duyệt, bàn giao
-- ------------------------------------------------------------

CREATE TABLE edit_tasks (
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
CREATE INDEX idx_edit_tasks_album ON edit_tasks (album_id);

CREATE TABLE edit_task_photos (
    task_id   UUID NOT NULL REFERENCES edit_tasks(id) ON DELETE CASCADE,
    photo_id  UUID NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    added_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (task_id, photo_id)
);
CREATE INDEX idx_edit_task_photos_photo ON edit_task_photos (photo_id);

CREATE TABLE photo_versions (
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
CREATE INDEX idx_photo_versions_task ON photo_versions (task_id) WHERE task_id IS NOT NULL;
-- Nộp lại đúng file đã nộp (trình duyệt thử lại) -> không tạo phiên bản trùng.
CREATE UNIQUE INDEX idx_photo_versions_checksum
    ON photo_versions (photo_id, checksum) WHERE checksum IS NOT NULL;

CREATE TABLE version_reviews (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    version_id  UUID NOT NULL REFERENCES photo_versions(id) ON DELETE CASCADE,
    client_id   UUID NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
    decision    TEXT NOT NULL CHECK (decision IN ('approved', 'changes_requested')),
    comment     TEXT CHECK (comment IS NULL OR char_length(comment) <= 2000),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_version_reviews_version ON version_reviews (version_id, created_at);

ALTER TABLE photos
    ADD COLUMN final_version_id UUID REFERENCES photo_versions(id) ON DELETE SET NULL;

CREATE TABLE deliveries (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id     UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    title        TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
    note         TEXT CHECK (note IS NULL OR char_length(note) <= 2000),
    photo_count  INTEGER NOT NULL DEFAULT 0,
    total_bytes  BIGINT NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_deliveries_album ON deliveries (album_id, created_at DESC);

CREATE TABLE delivery_items (
    delivery_id  UUID NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    photo_id     UUID NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    version_id   UUID REFERENCES photo_versions(id) ON DELETE SET NULL,
    PRIMARY KEY (delivery_id, photo_id)
);

CREATE TABLE delivery_downloads (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id     UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    delivery_id  UUID REFERENCES deliveries(id) ON DELETE SET NULL,
    client_id    UUID REFERENCES clients(id) ON DELETE SET NULL,
    client_name  TEXT,
    kind         TEXT NOT NULL CHECK (kind IN ('zip', 'photo')),
    photo_count  INTEGER NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_delivery_downloads_album ON delivery_downloads (album_id, created_at DESC);


-- ============================================================
-- GHI CHÚ: cache ảnh đã watermark (mục 6.3) đặt ở Redis theo đúng
-- đặc tả gốc (key dạng photo_id:client_id, có TTL), KHÔNG cần bảng
-- riêng trong Postgres — tránh trùng trách nhiệm giữa 2 lớp lưu trữ.
--
-- HƯỚNG PHÁT TRIỂN SAU (mục 9.2, chưa đưa vào phạm vi đồ án):
-- import thẳng ảnh vào Google Photos của khách hàng. Khi triển khai sẽ cần
-- thêm OAuth token của client_accounts (scope Google Photos Library API,
-- không dùng chung refresh token của photographers), và bảng riêng lưu
-- trạng thái từng lượt import — CHƯA thiết kế trong schema này.
-- ============================================================
