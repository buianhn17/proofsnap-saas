-- Sprint 4 – Client Gallery.
-- 1) Loại album + quyền tuỳ chỉnh: album_type đặt bộ quyền mặc định cho khách (chọn ảnh, ghi
--    chú, tìm bằng khuôn mặt, tải preview/JPG/RAW/final), client_permissions ghi đè từng quyền
--    ở cấp album; link mời ghi đè tiếp ở cấp từng khách (clientPermissions.js).
-- 2) Link mời cá nhân: mỗi khách 1 link riêng, vào thẳng album không cần PIN, có thể gắn sẵn
--    tên/SĐT, nhóm, quyền riêng, hạn dùng, số lần dùng; thu hồi được bất cứ lúc nào. Token lưu
--    dạng hash (tra cứu) + bản mã hoá AES (PTG copy lại link), không lưu plaintext.
-- 3) Lựa chọn cá nhân và nhóm: selection_mode = 'group' -> các khách cùng nhóm (VD "Nhà gái")
--    dùng CHUNG 1 danh sách ảnh chọn, hạn mức tính theo nhóm.
-- 4) Custom branding của nhiếp ảnh gia trên Client Portal (tên, màu nhấn, logo, liên hệ).
BEGIN;

ALTER TABLE albums
    ADD COLUMN IF NOT EXISTS album_type TEXT NOT NULL DEFAULT 'proofing'
        CHECK (album_type IN ('proofing', 'delivery', 'event')),
    ADD COLUMN IF NOT EXISTS client_permissions JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS selection_mode TEXT NOT NULL DEFAULT 'individual'
        CHECK (selection_mode IN ('individual', 'group')),
    ADD COLUMN IF NOT EXISTS welcome_message TEXT
        CHECK (welcome_message IS NULL OR char_length(welcome_message) <= 1000);

CREATE TABLE IF NOT EXISTS selection_groups (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id              UUID NOT NULL REFERENCES albums(id) ON DELETE CASCADE,
    name                  TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
    max_selectable_photos INTEGER CHECK (max_selectable_photos IS NULL OR max_selectable_photos > 0),
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_selection_groups_album_name ON selection_groups (album_id, lower(name));

CREATE TABLE IF NOT EXISTS album_invites (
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
CREATE INDEX IF NOT EXISTS idx_album_invites_album ON album_invites (album_id);

ALTER TABLE clients
    ADD COLUMN IF NOT EXISTS group_id  UUID REFERENCES selection_groups(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS invite_id UUID REFERENCES album_invites(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_clients_group ON clients (group_id) WHERE group_id IS NOT NULL;

ALTER TABLE photographers
    ADD COLUMN IF NOT EXISTS brand_name           TEXT CHECK (brand_name IS NULL OR char_length(brand_name) <= 80),
    ADD COLUMN IF NOT EXISTS brand_accent_color   TEXT CHECK (brand_accent_color IS NULL OR brand_accent_color ~ '^#[0-9a-fA-F]{6}$'),
    ADD COLUMN IF NOT EXISTS brand_logo           BYTEA,
    ADD COLUMN IF NOT EXISTS brand_logo_mime      TEXT CHECK (brand_logo_mime IS NULL OR brand_logo_mime IN ('image/png', 'image/jpeg', 'image/webp')),
    ADD COLUMN IF NOT EXISTS brand_website        TEXT CHECK (brand_website IS NULL OR char_length(brand_website) <= 200),
    ADD COLUMN IF NOT EXISTS brand_contact_phone  TEXT CHECK (brand_contact_phone IS NULL OR char_length(brand_contact_phone) <= 25),
    ADD COLUMN IF NOT EXISTS brand_welcome_message TEXT CHECK (brand_welcome_message IS NULL OR char_length(brand_welcome_message) <= 1000),
    ADD COLUMN IF NOT EXISTS brand_hide_platform  BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS brand_updated_at     TIMESTAMPTZ;

COMMIT;
