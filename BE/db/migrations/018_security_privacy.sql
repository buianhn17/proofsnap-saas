-- Security & Testing sprint.
-- 1) photographers.session_version: "Đăng xuất mọi thiết bị" tăng số này -> mọi JWT cũ của
--    PTG mất hiệu lực ngay (JWT mang `sv`, requireAuth so với DB).
-- 2) clients.access_key_hash: gắn danh tính khách (SĐT trong 1 album) với THIẾT BỊ đầu tiên
--    dùng nó. Trước đây ai có PIN cũng nhập SĐT của người khác để xem/sửa lựa chọn, ghi chú,
--    đồng ý tìm khuôn mặt của họ. Thiết bị lạ chỉ được xem ảnh tới khi PTG cho phép thiết bị
--    mới, hoặc khách vào bằng link mời gắn sẵn SĐT (PTG đã xác nhận danh tính).
-- 3) Nhật ký đồng ý đầy đủ: ghi cả lần RÚT đồng ý, phiên bản nội dung đồng ý, tự khai độ tuổi.
-- 4) privacy_audit_events: sự kiện quyền riêng tư KHÔNG chứa dữ liệu cá nhân (khách xoá dữ
--    liệu của mình, PTG cấp lại thiết bị...) — giữ được bằng chứng sau khi dữ liệu đã xoá.
BEGIN;

ALTER TABLE photographers
    ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 1;

ALTER TABLE clients
    ADD COLUMN IF NOT EXISTS access_key_hash TEXT CHECK (access_key_hash IS NULL OR access_key_hash ~ '^[0-9a-f]{64}$');

ALTER TABLE face_search_consent_logs
    ADD COLUMN IF NOT EXISTS action TEXT NOT NULL DEFAULT 'granted'
        CHECK (action IN ('granted', 'revoked')),
    ADD COLUMN IF NOT EXISTS consent_version TEXT,
    ADD COLUMN IF NOT EXISTS age_declaration TEXT CHECK (age_declaration IS NULL OR age_declaration IN ('adult', 'minor'));

CREATE TABLE IF NOT EXISTS privacy_audit_events (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    album_id    UUID REFERENCES albums(id) ON DELETE SET NULL,
    event       TEXT NOT NULL CHECK (event IN ('client_data_erased', 'device_reset', 'consent_audit_exported', 'retention_purge')),
    actor       TEXT NOT NULL CHECK (actor IN ('client', 'photographer', 'system')),
    details     JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_privacy_audit_album ON privacy_audit_events (album_id, created_at DESC);

COMMIT;
