BEGIN;

DROP INDEX IF EXISTS idx_photo_versions_checksum;

CREATE UNIQUE INDEX idx_photo_versions_checksum
    ON photo_versions (photo_id, checksum) WHERE checksum IS NOT NULL AND uploaded_by = 'photographer';

CREATE UNIQUE INDEX idx_photo_versions_task_checksum
    ON photo_versions (photo_id, task_id, checksum) WHERE checksum IS NOT NULL AND task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_delivery_items_version
    ON delivery_items (version_id) WHERE version_id IS NOT NULL;

COMMIT;
