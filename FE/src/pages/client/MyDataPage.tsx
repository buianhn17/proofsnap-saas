// Security sprint — khách xem toàn bộ dữ liệu của chính mình trong album và tự xoá dữ liệu.
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../lib/api";
import { getErrorMessage } from "../../lib/errors";
import { useClientAlbum } from "../../contexts/clientAlbum";

interface MyData {
  stored: boolean;
  client: { name: string; phone: string };
  face_search?: {
    consented_at: string | null;
    declared_minor: boolean | null;
    history: { action: "granted" | "revoked"; created_at: string; age_declaration: string | null }[];
  };
  selections?: { original_base_filename: string; selected_at: string }[];
  annotations?: { original_base_filename: string; note_text: string; created_at: string }[];
  edit_reviews?: { decision: string; comment: string | null; created_at: string }[];
}

function fmt(iso: string) {
  return new Date(iso).toLocaleString("vi-VN", { dateStyle: "short", timeStyle: "short" });
}

export default function MyDataPage() {
  const { album, access } = useClientAlbum();
  const navigate = useNavigate();
  const [data, setData] = useState<MyData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [erasing, setErasing] = useState(false);
  const albumId = album?.id;

  useEffect(() => {
    if (!albumId || access.identity_verified === false) return;
    let cancelled = false;
    api
      .get<MyData>(`/api/public/albums/${albumId}/me/data`)
      .then(({ data: body }) => !cancelled && setData(body))
      .catch((err) => !cancelled && setError(getErrorMessage(err, "Không tải được dữ liệu của bạn")));
    return () => {
      cancelled = true;
    };
  }, [albumId, access.identity_verified]);

  async function erase() {
    if (!albumId) return;
    setErasing(true);
    try {
      await api.post(`/api/public/albums/${albumId}/me/erase`, { confirm: true });
      navigate(`/a/${albumId}`, { replace: true });
    } catch (err) {
      setError(getErrorMessage(err, "Không xoá được dữ liệu, vui lòng thử lại"));
      setErasing(false);
    }
  }

  if (access.identity_verified === false) {
    return (
      <p className="rounded-xl border border-amber-500/30 bg-amber-950/40 p-4 text-sm text-amber-100">
        Thiết bị này chưa được xác thực cho số điện thoại của bạn nên không xem được dữ liệu cá nhân.
      </p>
    );
  }
  if (error) return <p role="alert" className="rounded-xl bg-rose-950/50 p-4 text-sm text-rose-200">{error}</p>;
  if (!data) return <p className="text-sm text-zinc-400">Đang tải…</p>;

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-[28px] font-bold leading-tight tracking-tight text-white">Dữ liệu của tôi</h1>
        <p className="mt-1 text-sm text-zinc-400">
          Mọi dữ liệu LensProof lưu về bạn trong album “{album?.name}”. Ảnh selfie dùng để tìm khuôn mặt không bao giờ được lưu.
        </p>
      </div>

      <section className="rounded-2xl border border-white/10 bg-zinc-900/60 p-4 text-sm">
        <h2 className="font-semibold text-white">Thông tin nhận diện</h2>
        <p className="mt-1 text-zinc-300">
          {data.client.name} · {data.client.phone}
        </p>
        <p className="mt-1 text-xs text-zinc-500">Dùng để ghi nhận lựa chọn và in watermark (nếu nhiếp ảnh gia bật).</p>
      </section>

      {!data.stored ? (
        <p className="text-sm text-zinc-400">Bạn chưa chọn ảnh, ghi chú hay đồng ý tìm khuôn mặt — LensProof chưa lưu gì thêm.</p>
      ) : (
        <>
          <section className="rounded-2xl border border-white/10 bg-zinc-900/60 p-4 text-sm">
            <h2 className="font-semibold text-white">Tìm ảnh bằng khuôn mặt</h2>
            <p className="mt-1 text-zinc-300">
              {data.face_search?.consented_at ? `Đang đồng ý từ ${fmt(data.face_search.consented_at)}` : "Không đồng ý"}
            </p>
            {(data.face_search?.history.length ?? 0) > 0 && (
              <ul className="mt-2 space-y-0.5 text-xs text-zinc-400">
                {data.face_search!.history.map((h, i) => (
                  <li key={i}>
                    {fmt(h.created_at)} — {h.action === "granted" ? "Đồng ý" : "Rút đồng ý"}
                    {h.age_declaration ? ` (tự khai ${h.age_declaration === "minor" ? "dưới 18" : "từ 18"} tuổi)` : ""}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="rounded-2xl border border-white/10 bg-zinc-900/60 p-4 text-sm">
            <h2 className="font-semibold text-white">Ảnh đã chọn ({data.selections?.length ?? 0})</h2>
            <p className="mt-1 break-words text-xs text-zinc-400">
              {data.selections?.map((s) => s.original_base_filename).join(", ") || "—"}
            </p>
          </section>
          <section className="rounded-2xl border border-white/10 bg-zinc-900/60 p-4 text-sm">
            <h2 className="font-semibold text-white">Ghi chú chỉnh sửa ({data.annotations?.length ?? 0})</h2>
            <ul className="mt-1 space-y-1 text-xs text-zinc-400">
              {data.annotations?.map((a, i) => (
                <li key={i}>
                  {a.original_base_filename}: “{a.note_text}”
                </li>
              ))}
            </ul>
          </section>
        </>
      )}

      <section className="rounded-2xl border border-rose-500/20 bg-rose-950/30 p-4 text-sm">
        <h2 className="font-semibold text-rose-100">Xoá dữ liệu của tôi trong album này</h2>
        <p className="mt-1 text-rose-200/80">
          Xoá vĩnh viễn lựa chọn, ghi chú, nhận xét bản chỉnh sửa và đồng ý tìm khuôn mặt của bạn, rồi đăng xuất. Nhiếp ảnh gia sẽ
          không còn thấy lựa chọn của bạn. Không thể hoàn tác.
        </p>
        {confirming ? (
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void erase()}
              disabled={erasing}
              className="h-11 rounded-xl bg-rose-600 px-4 font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
            >
              {erasing ? "Đang xoá…" : "Xác nhận xoá vĩnh viễn"}
            </button>
            <button type="button" onClick={() => setConfirming(false)} className="h-11 rounded-xl px-4 text-zinc-300 hover:bg-white/10">
              Huỷ
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            className="mt-3 h-11 rounded-xl border border-rose-400/40 px-4 font-semibold text-rose-200 hover:bg-rose-950/60"
          >
            Xoá dữ liệu của tôi
          </button>
        )}
      </section>
    </div>
  );
}
