// Thanh tab dưới của Client Portal trên điện thoại (< md): Thư viện · Đã chọn · Tìm khuôn mặt.
import { useLocation, useParams } from "react-router-dom";
import TabBar from "./ios/TabBar";
import { HeartIcon, ImagesIcon, ScanFaceIcon, SparklesIcon } from "./Icons";
import { useClientSelection } from "../contexts/clientSelection";
import { useClientAlbum } from "../contexts/clientAlbum";

export default function ClientTabBar() {
  const { albumId } = useParams<{ albumId: string }>();
  const { pathname, search } = useLocation();
  const { selectedCount } = useClientSelection();
  const { permissions } = useClientAlbum().access;
  const onGallery = pathname.endsWith("/gallery");
  const liked = permissions.can_select && onGallery && new URLSearchParams(search).get("view") === "liked";
  return (
    <TabBar
      label="Điều hướng album"
      items={[
        { to: `/a/${albumId}/gallery`, label: "Thư viện", icon: <ImagesIcon size={22} />, isActive: onGallery && !liked },
        // Sprint 4 — ẩn tab khi album/link mời không có quyền tương ứng.
        ...(permissions.can_select
          ? [
              {
                to: `/a/${albumId}/gallery?view=liked`,
                label: "Đã chọn",
                icon: <HeartIcon size={22} fill={liked ? "currentColor" : "none"} />,
                badge: selectedCount,
                isActive: liked,
              },
            ]
          : []),
        ...(permissions.can_face_search
          ? [{ to: `/a/${albumId}/face-search`, label: "Tìm khuôn mặt", icon: <ScanFaceIcon size={22} />, isActive: pathname.endsWith("/face-search") }]
          : []),
        // Sprint 5 — xem & duyệt bản chỉnh sửa.
        { to: `/a/${albumId}/edits`, label: "Bản sửa", icon: <SparklesIcon size={22} />, isActive: pathname.endsWith("/edits") },
      ]}
    />
  );
}
