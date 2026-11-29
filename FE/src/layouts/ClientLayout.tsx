import { useContext } from "react";
import { ClientAlbumContext } from "../contexts/clientAlbum";
import ClientTabBar from "../components/ClientTabBar";
import DeadlineCountdownBar from "../components/DeadlineCountdownBar";
import { Link, Outlet, useLocation, useParams } from "react-router-dom";
import SkipLink from "../components/SkipLink";
import {
  brandingLogoSrc,
  brandStyle,
  useAlbumBranding,
  type AlbumBranding,
} from "../lib/clientAccess";

function NavItem({
  to,
  active,
  children,
}: {
  to: string;
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <Link
      to={to}
      aria-current={active ? "page" : undefined}
      className={`shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
        active
          ? "bg-white/10 text-white"
          : "text-zinc-400 hover:bg-white/5 hover:text-zinc-100"
      }`}
    >
      {children}
    </Link>
  );
}

/** Sprint 4 — logo/tên studio của nhiếp ảnh gia thay cho chữ LensProof (nếu PTG đã đặt). */
function StudioMark({ branding }: { branding: AlbumBranding }) {
  const logo = brandingLogoSrc(branding);
  const content = (
    <span className="flex min-w-0 items-center gap-2.5">
      {logo && (
        <img src={logo} alt="" width={32} height={32} className="size-8 shrink-0 rounded-lg object-contain" />
      )}
      {branding.brand_name && (
        <span className="truncate text-base font-bold tracking-tight text-white">{branding.brand_name}</span>
      )}
    </span>
  );
  return branding.website ? (
    <a href={branding.website} target="_blank" rel="noreferrer" className="min-w-0">
      {content}
    </a>
  ) : (
    content
  );
}

function BrandMark() {
  return (
    <div className="flex items-center gap-2.5">
      <div className="relative flex size-8 shrink-0 items-center justify-center rounded-lg border border-white/15 bg-zinc-900">
        <svg
          className="size-4 text-zinc-300"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" className="opacity-30" />
          <path d="m14.31 8 5.74 9.94" />
          <path d="M9.69 8h11.48" />
          <path d="m7.38 12 5.74-9.94" />
          <path d="M9.69 16 3.95 6.06" />
          <path d="M14.31 16H2.83" />
          <path d="m16.62 12-5.74 9.94" />
        </svg>
        <span className="absolute size-1 rounded-full bg-indigo-400" />
      </div>
      <span className="text-base font-bold tracking-tight text-white" translate="no">
        LensProof
      </span>
    </div>
  );
}

export default function ClientLayout() {
  const { albumId } = useParams<{ albumId: string }>();
  const location = useLocation();
  const client = useContext(ClientAlbumContext);
  const permissions = client?.album ? client.access.permissions : undefined;
  const branding = useAlbumBranding(albumId);
  const hasStudioMark = Boolean(branding && (branding.brand_name || branding.logo_url));
  const isAlbumScoped = client !== null;
  const isLiked = permissions?.can_select === true && location.pathname.endsWith("/gallery") &&
    new URLSearchParams(location.search).get("view") === "liked";
  const isGallery = location.pathname.endsWith("/gallery") && !isLiked;
  const isFaceSearch = location.pathname.endsWith("/face-search");
  const isEdits = location.pathname.endsWith("/edits");

  const nav = permissions ? (
    <>
      <NavItem to={`/a/${albumId}/gallery`} active={isGallery}>
        Thư viện
      </NavItem>
      {permissions.can_select && <NavItem to={`/a/${albumId}/gallery?view=liked`} active={isLiked}>
        Đã chọn
      </NavItem>}
      {permissions.can_face_search && <NavItem to={`/a/${albumId}/face-search`} active={isFaceSearch}>
        Tìm bằng khuôn mặt
      </NavItem>}
      <NavItem to={`/a/${albumId}/edits`} active={isEdits}>
        Bản chỉnh sửa
      </NavItem>
    </>
  ) : null;

  return (
    <div style={brandStyle(branding)} className="min-h-dvh bg-[#090a0f] text-zinc-100 antialiased selection:bg-indigo-500/30">
      <SkipLink />
      <header className="sticky top-0 z-30 border-b border-white/10 bg-zinc-950/80 pt-[env(safe-area-inset-top)] backdrop-blur-xl">
        <div className="mx-auto flex h-12 max-w-6xl items-center justify-between gap-4 px-4 sm:h-14 sm:px-6">
          {hasStudioMark && branding ? <StudioMark branding={branding} /> : <BrandMark />}
          {nav && (
            <nav aria-label="Điều hướng album" className="hidden items-center gap-1 md:flex">
              {nav}
            </nav>
          )}
        </div>
      </header>
      {/* Mobile: chừa chỗ cho thanh tab dưới (+ thanh "Gửi lựa chọn" của trang Thư viện). */}
      <main
        id="main"
        tabIndex={-1}
        className={`mx-auto max-w-6xl focus:outline-none px-4 py-4 sm:px-6 sm:py-8 ${
          isAlbumScoped
            ? "pb-[calc(9rem+env(safe-area-inset-bottom))] md:pb-28"
            : "pb-[max(1.5rem,env(safe-area-inset-bottom))]"
        }`}
      >
        {isAlbumScoped && <DeadlineCountdownBar />}
        <Outlet />
        {isAlbumScoped && (
          <p className="mt-10 text-center text-xs text-zinc-500">
            <Link to={`/a/${albumId}/privacy`} className="hover:text-zinc-300 hover:underline">
              Dữ liệu của tôi & quyền riêng tư
            </Link>
          </p>
        )}
        {hasStudioMark && !branding?.hide_platform && (
          <p className="mt-10 text-center text-xs text-zinc-600">
            Album được chia sẻ qua <span translate="no">LensProof</span>
          </p>
        )}
      </main>
      {permissions && <ClientTabBar />}
    </div>
  );
}
