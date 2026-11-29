// Đồng bộ giờ nhiều máy ảnh SAU KHI upload (trang album). Đọc các thân máy từ
// GET /api/albums/:id/cameras; PTG đổi độ lệch -> PATCH, BE tính lại captured_at từ giờ EXIF gốc
// rồi trang album tải lại danh sách ảnh theo thứ tự mới. Chỉ hiện khi album có >= 2 máy ảnh.
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { getErrorMessage } from "../lib/errors";
import { cameraLabel, type CameraGroup, type CameraOffsets } from "../lib/cameraSync";
import type { AlbumCamera } from "../lib/types";
import CameraSyncPanel from "./CameraSyncPanel";

interface AlbumCameraSyncProps {
  albumId: string;
  /** Đổi khi số ảnh trong album đổi (upload thêm) — tải lại danh sách máy ảnh. */
  photoCount: number;
  /** Sau khi đổi độ lệch: thứ tự ảnh đã đổi, trang cha tải lại danh sách ảnh. */
  onOffsetsChanged: () => void;
}

function toGroups(cameras: AlbumCamera[]): CameraGroup[] {
  return cameras.map((camera) => ({
    key: camera.camera_key,
    label: cameraLabel({
      cameraMake: camera.camera_make,
      cameraModel: camera.camera_model,
      cameraSerial: camera.camera_serial,
    }),
    photoCount: camera.photo_count,
    firstCapturedMs: camera.first_captured_at ? Date.parse(camera.first_captured_at) : null,
    lastCapturedMs: camera.last_captured_at ? Date.parse(camera.last_captured_at) : null,
  }));
}

export default function AlbumCameraSync({ albumId, photoCount, onOffsetsChanged }: AlbumCameraSyncProps) {
  const [cameras, setCameras] = useState<AlbumCamera[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (photoCount === 0) return;
    let cancelled = false;
    api
      .get<{ cameras: AlbumCamera[] }>(`/api/albums/${albumId}/cameras`)
      .then(({ data }) => !cancelled && setCameras(data.cameras))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [albumId, photoCount]);

  const groups = useMemo(() => toGroups(cameras), [cameras]);
  const offsets = useMemo<CameraOffsets>(
    () => Object.fromEntries(cameras.map((camera) => [camera.camera_key, camera.time_offset_seconds])),
    [cameras]
  );

  async function handleChange(cameraKey: string, offsetSeconds: number) {
    setBusyKey(cameraKey);
    setError(null);
    try {
      const { data } = await api.patch<{ cameras: AlbumCamera[] }>(`/api/albums/${albumId}/cameras`, {
        camera_key: cameraKey,
        time_offset_seconds: offsetSeconds,
      });
      setCameras(data.cameras);
      onOffsetsChanged();
    } catch (err) {
      setError(getErrorMessage(err, "Không lưu được độ lệch giờ"));
    } finally {
      setBusyKey(null);
    }
  }

  if (groups.length < 2) return null;
  return (
    <CameraSyncPanel
      cameras={groups}
      offsets={offsets}
      onChange={handleChange}
      busyKey={busyKey}
      error={error}
      description="Album có ảnh từ nhiều máy. Nếu đồng hồ các máy lệch nhau, nhập độ lệch cho máy chạy sai giờ (âm = máy chạy nhanh) — thứ tự ảnh của khách được sắp lại theo giờ đã đồng bộ. Giờ gốc của máy luôn được giữ nên chỉnh lại bao nhiêu lần cũng được."
    />
  );
}
