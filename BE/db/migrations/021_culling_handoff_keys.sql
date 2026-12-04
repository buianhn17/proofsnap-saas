ALTER TABLE scenes ADD COLUMN cull_key text;
CREATE UNIQUE INDEX scenes_album_cull_key_idx ON scenes (album_id, cull_key);

ALTER TABLE burst_clusters ADD COLUMN cull_key text;
CREATE UNIQUE INDEX burst_clusters_cull_key_idx ON burst_clusters (cull_key);
