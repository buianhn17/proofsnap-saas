// Sprint 4 — PTG cấu hình Client Gallery của 1 album: loại album + quyền khách, chọn ảnh cá
// nhân/nhóm, lời chào, và link mời cá nhân (mỗi link có thể gắn sẵn tên/SĐT, nhóm, quyền riêng).
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { getErrorMessage } from "../lib/errors";
import type { Album } from "../lib/types";
import {
  ALBUM_TYPE_DESCRIPTION,
  ALBUM_TYPE_LABEL,
  compactOverrides,
  PERMISSION_LABEL,
  TYPE_DEFAULTS,
  type AlbumType,
  type PermissionKey,
  type PermissionOverrides,
} from "../lib/clientAccess";
import { policyStoresJpg, policyStoresRaw } from "../lib/storagePolicy";

interface SelectionGroup {
  id: string;
  name: string;
  max_selectable_photos: number | null;
  member_count: number;
  selected_count: number;
}

interface Invite {
  id: string;
  label: string;
  client_name: string | null;
  client_phone: string | null;
  group_id: string | null;
  group_name?: string | null;
  permissions: PermissionOverrides;
  expires_at: string | null;
  max_uses: number | null;
  use_count: number;
  revoked_at: string | null;
  last_used_at: string | null;
  token: string | null;
  client_count?: number;
}

const PERMISSION_KEYS = Object.keys(PERMISSION_LABEL) as PermissionKey[];
const DOWNLOAD_KEYS: PermissionKey[] = ["download_preview", "download_jpg", "download_raw", "download_final"];
/** Quyền hay chỉnh riêng cho 1 link mời. */
const INVITE_PERMISSION_KEYS: PermissionKey[] = ["can_select", "can_comment", "download_jpg", "download_raw"];

const inputClass =
  "w-full rounded-lg border border-white/10 bg-zinc-950 px-3 py-2 text-sm text-white placeholder:text-zinc-600 focus-visible:border-indigo-500 focus-visible:outline-none [color-scheme:dark]";

function inviteStatus(invite: Invite): { label: string; tone: string } {
  if (invite.revoked_at) return { label: "Đã thu hồi", tone: "text-zinc-500" };
  if (invite.expires_at && Date.parse(invite.expires_at) <= Date.now()) return { label: "Hết hạn", tone: "text-amber-300" };
  if (invite.max_uses !== null && invite.use_count >= invite.max_uses) return { label: "Hết lượt", tone: "text-amber-300" };
  return { label: "Đang dùng được", tone: "text-emerald-300" };
}

function inviteUrl(token: string): string {
  return `${window.location.origin}/i/${token}`;
}

/** Ô chọn 3 trạng thái: theo mặc định / bật / tắt. */
function TriState({
  id,
  value,
  inherited,
  onChange,
}: {
  id: string;
  value: boolean | undefined;
  inherited: boolean;
  onChange: (value: boolean | undefined) => void;
}) {
  return (
    <select
      id={id}
      value={value === undefined ? "inherit" : value ? "on" : "off"}
      onChange={(e) => onChange(e.target.value === "inherit" ? undefined : e.target.value === "on")}
      className="rounded-lg border border-white/10 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 [color-scheme:dark]"
    >
      <option value="inherit">Mặc định ({inherited ? "Bật" : "Tắt"})</option>
      <option value="on">Bật</option>
      <option value="off">Tắt</option>
    </select>
  );
}

export default function AlbumSharingPanel({ album, onAlbumChange }: { album: Album; onAlbumChange: (album: Album) => void }) {
  const id = useId();
  const albumType: AlbumType = album.album_type ?? "proofing";
  const [type, setType] = useState<AlbumType>(albumType);
  const [overrides, setOverrides] = useState<PermissionOverrides>(album.client_permissions ?? {});
  const [selectionMode, setSelectionMode] = useState(album.selection_mode ?? "individual");
  const [welcome, setWelcome] = useState(album.welcome_message ?? "");
  const [saving, setSaving] = useState(false);
  const [updatingDownload, setUpdatingDownload] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const [groups, setGroups] = useState<SelectionGroup[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [newGroupName, setNewGroupName] = useState("");
  const [newGroupLimit, setNewGroupLimit] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [inviteForm, setInviteForm] = useState({
    label: "",
    clientName: "",
    clientPhone: "",
    groupId: "",
    expiresAt: "",
    maxUses: "",
    permissions: {} as PermissionOverrides,
  });
  const [inviteOpen, setInviteOpen] = useState(false);

  const effective = { ...TYPE_DEFAULTS[type], ...overrides };
  const storesJpg = policyStoresJpg(album.storage_policy);
  const storesRaw = policyStoresRaw(album.storage_policy);

  const reload = useCallback(async () => {
    const [g, i] = await Promise.all([
      api.get<{ groups: SelectionGroup[] }>(`/api/albums/${album.id}/selection-groups`),
      api.get<{ invites: Invite[] }>(`/api/albums/${album.id}/invites`),
    ]);
    setGroups(g.data.groups);
    setInvites(i.data.invites);
  }, [album.id]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      api.get<{ groups: SelectionGroup[] }>(`/api/albums/${album.id}/selection-groups`),
      api.get<{ invites: Invite[] }>(`/api/albums/${album.id}/invites`),
    ])
      .then(([g, i]) => {
        if (cancelled) return;
        setGroups(g.data.groups);
        setInvites(i.data.invites);
      })
      .catch((err) => {
        if (!cancelled) setMessage({ tone: "error", text: getErrorMessage(err, "Không tải được link mời / nhóm") });
      });
    return () => {
      cancelled = true;
    };
  }, [album.id]);

  async function saveSettings() {
    setSaving(true);
    setMessage(null);
    try {
      const { data } = await api.patch<{ album: Album }>(`/api/albums/${album.id}`, {
        album_type: type,
        client_permissions: compactOverrides(overrides, TYPE_DEFAULTS[type]),
        selection_mode: selectionMode,
        welcome_message: welcome.trim() || null,
      });
      onAlbumChange(data.album);
      setOverrides(data.album.client_permissions ?? {});
      setMessage({ tone: "ok", text: "Đã lưu cấu hình chia sẻ." });
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không lưu được cấu hình") });
    } finally {
      setSaving(false);
    }
  }

  async function toggleUnlock() {
    setUpdatingDownload(true);
    setMessage(null);
    try {
      const { data } = await api.patch<{ album: Album }>(`/api/albums/${album.id}`, {
        download_zip_unlocked: !album.download_zip_unlocked,
      });
      onAlbumChange(data.album);
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không đổi được trạng thái mở khoá tải") });
    } finally {
      setUpdatingDownload(false);
    }
  }

  async function addGroup(event: FormEvent) {
    event.preventDefault();
    if (!newGroupName.trim()) return;
    try {
      await api.post(`/api/albums/${album.id}/selection-groups`, {
        name: newGroupName.trim(),
        max_selectable_photos: newGroupLimit ? Number(newGroupLimit) : null,
      });
      setNewGroupName("");
      setNewGroupLimit("");
      await reload();
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không tạo được nhóm") });
    }
  }

  async function removeGroup(group: SelectionGroup) {
    if (!window.confirm(`Xoá nhóm "${group.name}"? Thành viên trở về chọn ảnh cá nhân, ảnh họ đã chọn vẫn giữ.`)) return;
    try {
      await api.delete(`/api/albums/${album.id}/selection-groups/${group.id}`);
      await reload();
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không xoá được nhóm") });
    }
  }

  async function createInvite(event: FormEvent) {
    event.preventDefault();
    try {
      const albumEffective = { ...TYPE_DEFAULTS[albumType], ...(album.client_permissions ?? {}) };
      const { data } = await api.post<{ invite: Invite }>(`/api/albums/${album.id}/invites`, {
        label: inviteForm.label,
        client_name: inviteForm.clientName || null,
        client_phone: inviteForm.clientPhone || null,
        group_id: inviteForm.groupId || null,
        expires_at: inviteForm.expiresAt ? new Date(inviteForm.expiresAt).toISOString() : null,
        max_uses: inviteForm.maxUses ? Number(inviteForm.maxUses) : null,
        permissions: compactOverrides(inviteForm.permissions, albumEffective),
      });
      setInviteForm({ label: "", clientName: "", clientPhone: "", groupId: "", expiresAt: "", maxUses: "", permissions: {} });
      setInviteOpen(false);
      await reload();
      if (data.invite.token) await copyLink(data.invite.id, data.invite.token);
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không tạo được link mời") });
    }
  }

  async function copyLink(inviteId: string, token: string) {
    try {
      await navigator.clipboard.writeText(inviteUrl(token));
      setCopiedId(inviteId);
      window.setTimeout(() => setCopiedId(null), 2000);
    } catch {
      window.prompt("Copy link mời:", inviteUrl(token));
    }
  }

  async function revokeInvite(invite: Invite) {
    if (!window.confirm(`Thu hồi link "${invite.label}"? Người đang dùng link này sẽ bị đăng xuất khỏi album ngay.`)) return;
    try {
      await api.post(`/api/albums/${album.id}/invites/${invite.id}/revoke`);
      await reload();
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không thu hồi được link") });
    }
  }

  async function removeInvite(invite: Invite) {
    if (!window.confirm(`Xoá hẳn link "${invite.label}"?`)) return;
    try {
      await api.delete(`/api/albums/${album.id}/invites/${invite.id}`);
      await reload();
    } catch (err) {
      setMessage({ tone: "error", text: getErrorMessage(err, "Không xoá được link") });
    }
  }

  const dirty =
    type !== albumType ||
    selectionMode !== (album.selection_mode ?? "individual") ||
    (welcome.trim() || null) !== (album.welcome_message ?? null) ||
    JSON.stringify(compactOverrides(overrides, TYPE_DEFAULTS[type])) !== JSON.stringify(album.client_permissions ?? {});

  return (
    <section aria-label="Quyền và link mời" className="rounded-xl border border-white/10 bg-zinc-900/50 p-4 sm:p-5">
      {message && (
        <p
          role={message.tone === "error" ? "alert" : "status"}
          className={`mt-3 rounded-lg px-3 py-2 text-sm ${message.tone === "error" ? "bg-rose-950/50 text-rose-300" : "bg-emerald-950/50 text-emerald-300"}`}
        >
          {message.text}
        </p>
      )}

      <div className="mt-4 grid gap-5 lg:grid-cols-2">
        {/* Loại album + quyền */}
        <div>
          <label htmlFor={`${id}-type`} className="text-sm font-medium text-zinc-300">Loại album</label>
          <select
            id={`${id}-type`}
            value={type}
            onChange={(e) => setType(e.target.value as AlbumType)}
            className={`${inputClass} mt-1.5`}
          >
            {(Object.keys(ALBUM_TYPE_LABEL) as AlbumType[]).map((value) => (
              <option key={value} value={value}>{ALBUM_TYPE_LABEL[value]}</option>
            ))}
          </select>
          <p className="mt-1 text-xs text-zinc-500">{ALBUM_TYPE_DESCRIPTION[type]}</p>

          <ul className="mt-3 divide-y divide-white/5 rounded-xl border border-white/10">
            {PERMISSION_KEYS.map((key) => {
              const unavailable = (key === "download_jpg" && !storesJpg) || (key === "download_raw" && !storesRaw);
              return (
                <li key={key} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                  <label htmlFor={`${id}-${key}`} className={unavailable ? "text-zinc-500" : "text-zinc-200"}>
                    {PERMISSION_LABEL[key]}
                    {unavailable && <span className="block text-[11px]">Album không lưu loại file này (chính sách lưu trữ)</span>}
                  </label>
                  <TriState
                    id={`${id}-${key}`}
                    value={overrides[key]}
                    inherited={TYPE_DEFAULTS[type][key]}
                    onChange={(value) => setOverrides((prev) => ({ ...prev, [key]: value }))}
                  />
                </li>
              );
            })}
            <li className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
              <label htmlFor={`${id}-scope`} className="text-zinc-200">Phạm vi tải</label>
              <select
                id={`${id}-scope`}
                value={overrides.download_scope ?? "inherit"}
                onChange={(e) =>
                  setOverrides((prev) => ({
                    ...prev,
                    download_scope: e.target.value === "inherit" ? undefined : (e.target.value as "selected" | "all"),
                  }))
                }
                className="rounded-lg border border-white/10 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 [color-scheme:dark]"
              >
                <option value="inherit">
                  Mặc định ({TYPE_DEFAULTS[type].download_scope === "all" ? "cả album" : "ảnh đã chọn"})
                </option>
                <option value="selected">Chỉ ảnh khách đã chọn</option>
                <option value="all">Cả album</option>
              </select>
            </li>
          </ul>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-zinc-950/60 px-3 py-2 text-sm">
            <span className={album.download_zip_unlocked ? "text-emerald-300" : "text-zinc-400"}>
              {album.download_zip_unlocked ? "Đã mở khoá tải ảnh" : "Chưa mở khoá tải — khách chưa tải được gì"}
            </span>
            <button
              type="button"
              onClick={toggleUnlock}
              disabled={updatingDownload}
              className="min-h-10 rounded-lg border border-white/10 px-3 text-xs font-medium text-zinc-100 hover:bg-white/10 disabled:opacity-50"
            >
              {updatingDownload ? "Đang cập nhật…" : album.download_zip_unlocked ? "Khoá tải" : "Mở khoá tải"}
            </button>
          </div>
          {effective && DOWNLOAD_KEYS.every((key) => !effective[key]) && (
            <p className="mt-1 text-xs text-zinc-500">Không có quyền tải nào đang bật.</p>
          )}
        </div>

        {/* Chọn ảnh + lời chào */}
        <div>
          <fieldset>
            <legend className="text-sm font-medium text-zinc-300">Cách khách chọn ảnh</legend>
            <div className="mt-1.5 flex gap-2">
              {(["individual", "group"] as const).map((mode) => (
                <label
                  key={mode}
                  className={`flex-1 cursor-pointer rounded-lg border px-3 py-2 text-sm ${
                    selectionMode === mode ? "border-indigo-500 bg-indigo-500/10 text-white" : "border-white/10 text-zinc-400"
                  }`}
                >
                  <input
                    type="radio"
                    name={`${id}-mode`}
                    value={mode}
                    checked={selectionMode === mode}
                    onChange={() => setSelectionMode(mode)}
                    className="sr-only"
                  />
                  {mode === "individual" ? "Mỗi khách 1 danh sách" : "Theo nhóm (danh sách chung)"}
                </label>
              ))}
            </div>
          </fieldset>

          {selectionMode === "group" && (
            <div className="mt-3 rounded-xl border border-white/10 p-3">
              <p className="text-xs text-zinc-500">
                Khách vào bằng link mời gắn nhóm sẽ chọn chung 1 danh sách với cả nhóm. Hạn mức nhóm để trống = theo hạn mức album.
              </p>
              <ul className="mt-2 space-y-1.5">
                {groups.map((group) => (
                  <li key={group.id} className="flex items-center justify-between gap-2 text-sm">
                    <span className="text-zinc-200">
                      {group.name}{" "}
                      <span className="text-xs text-zinc-500">
                        · {group.member_count} người · {group.selected_count}
                        {group.max_selectable_photos ? `/${group.max_selectable_photos}` : ""} ảnh
                      </span>
                    </span>
                    <button type="button" onClick={() => removeGroup(group)} className="text-xs text-zinc-500 hover:text-rose-300">
                      Xoá
                    </button>
                  </li>
                ))}
              </ul>
              <form onSubmit={addGroup} className="mt-2 flex gap-2">
                <input
                  aria-label="Tên nhóm"
                  value={newGroupName}
                  onChange={(e) => setNewGroupName(e.target.value)}
                  placeholder="VD: Nhà gái"
                  className={inputClass}
                />
                <input
                  aria-label="Hạn mức ảnh của nhóm"
                  value={newGroupLimit}
                  onChange={(e) => setNewGroupLimit(e.target.value.replace(/\D/g, ""))}
                  placeholder="Hạn mức"
                  inputMode="numeric"
                  className={`${inputClass} w-24`}
                />
                <button type="submit" className="shrink-0 rounded-lg bg-white/10 px-3 text-sm text-white hover:bg-white/15">
                  Thêm
                </button>
              </form>
            </div>
          )}

          <label htmlFor={`${id}-welcome`} className="mt-4 block text-sm font-medium text-zinc-300">
            Lời chào trên trang album
          </label>
          <textarea
            id={`${id}-welcome`}
            value={welcome}
            maxLength={1000}
            rows={3}
            onChange={(e) => setWelcome(e.target.value)}
            placeholder="Để trống = dùng lời chào chung trong Cài đặt › Thương hiệu"
            className={`${inputClass} mt-1.5`}
          />

          <button
            type="button"
            onClick={saveSettings}
            disabled={saving || !dirty}
            className="mt-3 rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400 disabled:opacity-50"
          >
            {saving ? "Đang lưu…" : "Lưu cấu hình"}
          </button>
        </div>
      </div>

      {/* Link mời */}
      <div className="mt-6 border-t border-white/10 pt-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-white">Link mời cá nhân</h3>
          <button
            type="button"
            onClick={() => setInviteOpen((open) => !open)}
            className="rounded-lg border border-white/10 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-white/10"
          >
            {inviteOpen ? "Đóng" : "+ Tạo link mời"}
          </button>
        </div>
        <p className="mt-1 text-xs text-zinc-500">
          Khách mở link là vào thẳng album, không cần PIN. Thu hồi link thì người đang dùng bị đăng xuất ngay.{" "}
          <a
            href={`${import.meta.env.VITE_API_BASE_URL ?? ""}/api/albums/${album.id}/consent-audit?format=csv`}
            className="text-indigo-300 hover:underline"
          >
            Tải nhật ký đồng ý tìm khuôn mặt (CSV)
          </a>
        </p>

        {inviteOpen && (
          <form onSubmit={createInvite} className="mt-3 grid gap-3 rounded-xl border border-white/10 bg-zinc-950/50 p-3 sm:grid-cols-2">
            <input
              required
              aria-label="Tên link"
              value={inviteForm.label}
              onChange={(e) => setInviteForm((f) => ({ ...f, label: e.target.value }))}
              placeholder="Tên link (VD: Cô dâu) *"
              className={inputClass}
            />
            {selectionMode === "group" && groups.length > 0 ? (
              <select
                aria-label="Nhóm"
                value={inviteForm.groupId}
                onChange={(e) => setInviteForm((f) => ({ ...f, groupId: e.target.value }))}
                className={inputClass}
              >
                <option value="">Không thuộc nhóm</option>
                {groups.map((group) => (
                  <option key={group.id} value={group.id}>Nhóm: {group.name}</option>
                ))}
              </select>
            ) : (
              <span />
            )}
            <input
              aria-label="Tên khách gắn sẵn"
              value={inviteForm.clientName}
              onChange={(e) => setInviteForm((f) => ({ ...f, clientName: e.target.value }))}
              placeholder="Tên khách (để trống: khách tự nhập)"
              className={inputClass}
            />
            <input
              aria-label="SĐT khách gắn sẵn"
              value={inviteForm.clientPhone}
              inputMode="tel"
              onChange={(e) => setInviteForm((f) => ({ ...f, clientPhone: e.target.value }))}
              placeholder="SĐT khách (để trống: khách tự nhập)"
              className={inputClass}
            />
            <label className="text-xs text-zinc-400">
              Hết hạn
              <input
                type="datetime-local"
                value={inviteForm.expiresAt}
                onChange={(e) => setInviteForm((f) => ({ ...f, expiresAt: e.target.value }))}
                className={`${inputClass} mt-1`}
              />
            </label>
            <label className="text-xs text-zinc-400">
              Số lần dùng tối đa
              <input
                value={inviteForm.maxUses}
                inputMode="numeric"
                onChange={(e) => setInviteForm((f) => ({ ...f, maxUses: e.target.value.replace(/\D/g, "") }))}
                placeholder="Không giới hạn"
                className={`${inputClass} mt-1`}
              />
            </label>
            <div className="sm:col-span-2">
              <p className="text-xs font-medium text-zinc-400">Quyền riêng cho link này</p>
              <div className="mt-1.5 grid gap-2 sm:grid-cols-2">
                {INVITE_PERMISSION_KEYS.map((key) => (
                  <label key={key} htmlFor={`${id}-inv-${key}`} className="flex items-center justify-between gap-2 text-sm text-zinc-200">
                    {PERMISSION_LABEL[key]}
                    <TriState
                      id={`${id}-inv-${key}`}
                      value={inviteForm.permissions[key]}
                      inherited={effective[key]}
                      onChange={(value) =>
                        setInviteForm((f) => ({ ...f, permissions: { ...f.permissions, [key]: value } }))
                      }
                    />
                  </label>
                ))}
              </div>
            </div>
            <div className="sm:col-span-2">
              <button type="submit" className="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-400">
                Tạo & copy link
              </button>
            </div>
          </form>
        )}

        {invites.length > 0 && (
          <ul className="mt-3 divide-y divide-white/5 rounded-xl border border-white/10">
            {invites.map((invite) => {
              const status = inviteStatus(invite);
              const extra = Object.keys(invite.permissions ?? {}).length;
              return (
                <li key={invite.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-sm">
                  <span className="min-w-0">
                    <span className="font-medium text-zinc-100">{invite.label}</span>
                    <span className="block text-xs text-zinc-500">
                      {[
                        invite.client_name,
                        invite.group_name ? `Nhóm ${invite.group_name}` : null,
                        `${invite.use_count}${invite.max_uses ? `/${invite.max_uses}` : ""} lượt mở`,
                        extra > 0 ? `${extra} quyền riêng` : null,
                        invite.expires_at ? `hết hạn ${new Date(invite.expires_at).toLocaleDateString("vi-VN")}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                      {" · "}
                      <span className={status.tone}>{status.label}</span>
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    {invite.token && !invite.revoked_at && (
                      <button
                        type="button"
                        onClick={() => copyLink(invite.id, invite.token!)}
                        className="rounded-lg border border-white/10 px-2.5 py-1 text-xs text-zinc-100 hover:bg-white/10"
                      >
                        {copiedId === invite.id ? "Đã copy!" : "Copy link"}
                      </button>
                    )}
                    {!invite.revoked_at && (
                      <button type="button" onClick={() => revokeInvite(invite)} className="text-xs text-amber-300 hover:text-amber-200">
                        Thu hồi
                      </button>
                    )}
                    <button type="button" onClick={() => removeInvite(invite)} className="text-xs text-zinc-500 hover:text-rose-300">
                      Xoá
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
