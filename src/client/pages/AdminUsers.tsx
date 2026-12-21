import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../api";
import { appPath } from "../basePath";
import { copyTextToClipboard } from "../clipboard";
import { ConfirmDialog, Modal } from "../Dialog";
import { errorMessage } from "../errors";
import { useSuccessNotice } from "../SuccessNotice";
import { UserAvatar } from "../UserAvatar";
import { InfoPopover } from "../InfoPopover";
import type { UserManagementSummary } from "../../shared/userManagement";
import type { ProjectListPagination, SiteConfig, User } from "../types";
import {
  ArrowLeft, CheckCircle2, ChevronLeft, ChevronRight, Copy, Dices, Eye, EyeOff, KeyRound, LoaderCircle, LockKeyhole, MoreHorizontal, Search, Trash2,
  UserPlus, Users, X
} from "lucide-react";

function randomPassword(length = 10): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%";
  const values = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(values, (value) => alphabet[value % alphabet.length]).join("");
}

type RestrictedUserSetting = "demote" | "promote" | "allowProjectCreation" | "denyProjectCreation";

interface PendingUserSetting {
  target: User;
  setting: RestrictedUserSetting;
}

const emptyCreateForm = { username: "", displayName: "", password: "", role: "user" as "user" | "admin", canCreateProjects: false };

export function AdminUsers({ currentUser, minPasswordLength, onBack }: { currentUser: User; minPasswordLength: SiteConfig["minPasswordLength"]; onBack: () => void }) {
  const { t } = useTranslation();
  const [users, setUsers] = useState<User[]>([]);
  const [summary, setSummary] = useState<UserManagementSummary | null>(null);
  const [query, setQuery] = useState("");
  const [pageNumber, setPageNumber] = useState(1);
  const [pagination, setPagination] = useState<ProjectListPagination>({ page: 1, pageSize: 20, total: 0, totalPages: 0 });
  const [loading, setLoading] = useState(true);
  const [listFailed, setListFailed] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [error, setError] = useState("");
  const completedAction = useSuccessNotice();
  const [mutationBusy, setMutationBusy] = useState(false);
  const [formError, setFormError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState(emptyCreateForm);
  const [createdLogin, setCreatedLogin] = useState<{ username: string; password: string } | null>(null);
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyNotice = useSuccessNotice();
  const addUserButton = useRef<HTMLButtonElement>(null);
  const loginDetails = useRef<HTMLDivElement>(null);
  const copyAttempt = useRef(0);
  const [resetTarget, setResetTarget] = useState<User | null>(null);
  const [resetValue, setResetValue] = useState("");
  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<User | null>(null);
  const [deleteProjects, setDeleteProjects] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [pendingSetting, setPendingSetting] = useState<PendingUserSetting | null>(null);
  const [pendingSettingBusy, setPendingSettingBusy] = useState(false);
  const [pendingSettingError, setPendingSettingError] = useState("");
  const search = query.trim();
  const refreshUsers = () => setRefreshNonce((current) => current + 1);
  useEffect(() => {
    const controller = new AbortController();
    setExpandedUserId(null);
    setLoading(true);
    setListFailed(false);
    setError("");
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ page: String(pageNumber) });
      if (search) params.set("q", search);
      void api<{ users: User[]; pagination: ProjectListPagination; summary: UserManagementSummary }>(`/api/admin/users?${params}`, { signal: controller.signal })
        .then((result) => {
          if (controller.signal.aborted) return;
          setUsers(result.users);
          setSummary(result.summary);
          setPagination(result.pagination);
          setPageNumber(result.pagination.page);
        })
        .catch((requestError) => {
          if (controller.signal.aborted) return;
          setError(errorMessage(requestError));
          setListFailed(true);
        })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, search ? 200 : 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [search, pageNumber, refreshNonce]);
  const create = async () => {
    if (mutationBusy) return;
    if (createForm.password.length < minPasswordLength) return setFormError(t("auth.passwordMinimum", { count: minPasswordLength }));
    setMutationBusy(true); setFormError(""); completedAction.clear();
    try {
      const { user } = await api<{ user: User }>("/api/admin/users", { method: "POST", body: JSON.stringify({
        username: createForm.username,
        displayName: createForm.displayName || createForm.username,
        password: createForm.password,
        role: createForm.role,
        canCreateProjects: createForm.canCreateProjects
      }) });
      setCreatedLogin({ username: user.username, password: createForm.password });
      setCreateForm(emptyCreateForm);
      refreshUsers();
    } catch (e) { setFormError(errorMessage(e)); }
    finally { setMutationBusy(false); }
  };
  const closeCreate = () => {
    if (mutationBusy) return;
    copyAttempt.current += 1;
    setCreateOpen(false);
    setCreateForm(emptyCreateForm);
    setCreatedLogin(null);
    setPasswordVisible(false);
    setCopyBusy(false);
    setCopyFailed(false);
    copyNotice.clear();
    setFormError("");
  };
  const copyLogin = async () => {
    if (!createdLogin || copyBusy) return;
    const attempt = ++copyAttempt.current;
    setCopyBusy(true);
    setCopyFailed(false);
    copyNotice.clear();
    try {
      await copyTextToClipboard(t("users.loginDetailsText", {
        ...createdLogin, url: new URL(appPath("/"), window.location.origin).href
      }), () => copyAttempt.current === attempt ? loginDetails.current : null);
      if (copyAttempt.current === attempt) copyNotice.show("copied");
    } catch {
      if (copyAttempt.current === attempt) setCopyFailed(true);
    } finally {
      if (copyAttempt.current === attempt) setCopyBusy(false);
    }
  };
  const toggleRole = async (target: User) => {
    setPendingSetting({ target, setting: target.role === "admin" ? "demote" : "promote" });
    setPendingSettingError("");
  };
  const toggleProjectCreation = async (target: User) => {
    setPendingSetting({ target, setting: target.canCreateProjects ? "denyProjectCreation" : "allowProjectCreation" });
    setPendingSettingError("");
  };
  const applyRestrictedSetting = async () => {
    if (!pendingSetting || pendingSettingBusy) return;
    const { target, setting } = pendingSetting;
    const patch = setting === "demote"
        ? { role: "user" }
        : setting === "promote" ? { role: "admin" } : { canCreateProjects: setting === "allowProjectCreation" };
    setPendingSettingBusy(true);
    setPendingSettingError("");
    try {
      await api(`/api/admin/users/${target.id}`, { method: "PATCH", body: JSON.stringify(patch) });
      refreshUsers();
      setPendingSetting(null);
    } catch (e) { setPendingSettingError(errorMessage(e)); }
    finally { setPendingSettingBusy(false); }
  };
  const resetPassword = async () => {
    if (!resetTarget || !resetValue || mutationBusy) return;
    if (resetValue.length < minPasswordLength) return setFormError(t("auth.passwordMinimum", { count: minPasswordLength }));
    setMutationBusy(true); setFormError(""); completedAction.clear();
    try {
      await api(`/api/admin/users/${resetTarget.id}`, { method: "PATCH", body: JSON.stringify({ password: resetValue }) });
      completedAction.show(`reset:${resetTarget.id}`);
      setResetTarget(null); setResetValue("");
    } catch (e) { setFormError(errorMessage(e)); }
    finally { setMutationBusy(false); }
  };
  const remove = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError("");
    try {
      await api(`/api/admin/users/${deleteTarget.id}`, { method: "DELETE", body: JSON.stringify({ deleteProjects }) });
      setDeleteTarget(null); setDeleteProjects(false);
      refreshUsers();
    } catch (e) { setDeleteError(errorMessage(e)); }
    finally { setDeleting(false); }
  };
  const summaryItems = [
    { key: "totalUsers" as const, detail: summary ? t("users.summary.administrators", { count: summary.administrators }) : "" },
    { key: "projectCreators" as const, detail: summary ? t("users.summary.ofUsers", { count: summary.totalUsers }) : "" },
    { key: "totalProjects" as const, detail: summary ? t("users.summary.projectOwners", { count: summary.projectOwners }) : "" }
  ];
  return <section className="admin-users-page management-page">
    <div className="section-title"><div><h1><Users aria-hidden size={25} />{t("users.manage")}</h1><p className="muted">{t("users.onlyAdmin")}</p></div><button type="button" className="dashboard-back-button" onClick={onBack}><ArrowLeft size={14} />{t("navigation.backToProjects")}</button></div>
    <div className="admin-user-layout">
    <dl className="admin-user-summary" aria-label={t("users.overview")}>
      {summaryItems.map(({ key, detail }) =>
        <div key={key}><dt>{t(`users.summary.${key}`)}</dt><dd className={summary?.[key] === 0 ? "admin-user-zero" : undefined}><strong>{summary?.[key] ?? "—"}</strong>{detail && <span>{detail}</span>}</dd></div>)}
    </dl>
    <div className="admin-user-content">
    <div className="admin-user-toolbar">
      <div className="admin-user-filters">
      <div className="admin-user-search" role="search"><Search aria-hidden size={16} /><input role="searchbox" aria-label={t("users.searchPlaceholder")} placeholder={t("users.searchPlaceholder")} value={query} onChange={(event) => { setQuery(event.target.value); setPageNumber(1); }} />{query && <button type="button" aria-label={t("users.clearSearch")} title={t("users.clearSearch")} onClick={() => { setQuery(""); setPageNumber(1); }}><X aria-hidden size={14} /></button>}</div>
      {search && !loading && !listFailed && <span className="admin-user-count" role="status">{t("users.total", { count: pagination.total })}</span>}
      </div>
      <button ref={addUserButton} className="primary icon-button admin-user-add" onClick={() => { completedAction.clear(); setFormError(""); setCreateOpen(true); }}><UserPlus aria-hidden size={15} />{t("users.add")}</button>
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="table-card admin-user-table" aria-busy={loading}><table><thead><tr><th>{t("common.user")}</th><th>{t("users.role")}</th><th>{t("users.createProjects")}</th><th>{t("users.ownedProjects")}</th><th>{t("users.actions")}</th></tr></thead>
      <tbody>{loading ? <tr><td colSpan={5} className="admin-user-list-state"><span role="status"><LoaderCircle className="spin" size={16} />{t("common.loading")}</span></td></tr> : listFailed ? <tr><td colSpan={5} className="admin-user-list-state"><span>{t("users.loadFailed")}</span><button type="button" onClick={refreshUsers}>{t("common.retry")}</button></td></tr> : users.length === 0 ? <tr><td colSpan={5} className="admin-user-list-state">{t(search ? "users.noMatches" : "users.empty")}</td></tr> : users.map((target) => {
        const self = target.id === currentUser.id;
        const busy = mutationBusy || pendingSettingBusy;
        const expanded = expandedUserId === target.id;
        const resetDone = completedAction.message === `reset:${target.id}`;
        return <tr key={target.id}>
          <td><div className="admin-user-identity"><UserAvatar userId={target.id} name={target.displayName} username={target.username} avatarStyle={target.avatarStyle} className="admin-user-avatar" /><div><strong>{target.displayName}</strong><small>@{target.username}</small></div></div></td>
          <td>{self ? <span className="admin-user-badge" title={t("users.selfProtected")}><LockKeyhole size={12} aria-hidden />{t("common.admin")}</span> : <select className="admin-user-role" aria-label={t("users.roleFor", { username: target.username })} value={target.role} disabled={busy} onChange={() => void toggleRole(target)}><option value="user">{t("common.user")}</option><option value="admin">{t("common.admin")}</option></select>}</td>
          <td>{target.role === "admin" ? <span className="admin-user-locked" title={t("users.adminCreation")}><LockKeyhole size={12} aria-hidden />{t("users.alwaysAllowed")}</span> : <button type="button" className="admin-user-switch" role="switch" aria-checked={target.canCreateProjects} aria-label={t("users.creationFor", { username: target.username })} disabled={busy} onClick={() => void toggleProjectCreation(target)}><span /></button>}</td>
          <td className={!target.ownedProjects ? "admin-user-zero" : undefined}>{target.ownedProjects ?? 0}</td>
          <td><div className="admin-user-actions">
            <div className="admin-user-action-items" id={`user-actions-${target.id}`} hidden={!expanded}>
              <button type="button" className="icon-button" disabled={busy} title={t(resetDone ? "common.done" : "users.resetPassword")} aria-label={t("users.resetPassword")} onClick={() => { completedAction.clear(); setResetTarget(target); setResetValue(""); setFormError(""); }}>{resetDone ? <CheckCircle2 className="admin-user-action-confirmation" aria-hidden size={15} /> : <KeyRound aria-hidden size={15} />}<span className="sr-only" role="status">{resetDone ? t("common.done") : ""}</span></button>
              {!self && <button type="button" className="icon-button danger-text" disabled={busy} title={t("users.deleteTitle")} aria-label={t("users.deleteTitle")} onClick={() => { setDeleteTarget(target); setDeleteProjects(false); setDeleteError(""); }}><Trash2 size={15} aria-hidden /></button>}
            </div>
            <button type="button" className="icon-button admin-user-action-toggle" disabled={busy} aria-label={t("users.actionsFor", { username: target.username })} aria-expanded={expanded} aria-controls={`user-actions-${target.id}`} onClick={() => setExpandedUserId(expanded ? null : target.id)}><MoreHorizontal size={17} aria-hidden /></button>
          </div></td>
        </tr>;
      })}</tbody></table></div>
    {pagination.totalPages > 1 && <nav className="project-pagination admin-user-pagination" aria-label={t("users.pagination")}><button type="button" disabled={loading || listFailed || pagination.page <= 1} onClick={() => setPageNumber(pagination.page - 1)}><ChevronLeft size={15} />{t("users.previousPage")}</button><span>{t("users.pageOf", { page: pagination.page, totalPages: pagination.totalPages })}</span><button type="button" disabled={loading || listFailed || pagination.page >= pagination.totalPages} onClick={() => setPageNumber(pagination.page + 1)}>{t("users.nextPage")}<ChevronRight size={15} /></button></nav>}
    </div>
    </div>
    <Modal className="management-dialog" open={createOpen} title={t(createdLogin ? "users.userCreated" : "users.add")}
      description={createdLogin ? t("users.loginDetailsHint") : undefined}
      onOpenChange={(open) => { if (!open) closeCreate(); }}
      onCloseAutoFocus={(event) => { event.preventDefault(); addUserButton.current?.focus(); }}
      dismissOnOutsideClick={!createdLogin}
      footer={createdLogin ? <>
        <button type="button" className="icon-button" onClick={closeCreate}>{t("common.done")}</button>
        <button key="copy-login" type="button" autoFocus className="primary icon-button" aria-busy={copyBusy} disabled={copyBusy} onClick={() => void copyLogin()}>
          {copyNotice.message ? <CheckCircle2 aria-hidden size={14} /> : <Copy aria-hidden size={14} />}
          <span role="status">{t(copyNotice.message ? "users.loginDetailsCopied" : "users.copyLoginDetails")}</span>
        </button>
      </> : <><button type="button" className="icon-button" disabled={mutationBusy} onClick={closeCreate}><X aria-hidden size={14} />{t("common.cancel")}</button><button type="button" className="primary icon-button" disabled={mutationBusy || !createForm.username.trim() || createForm.password.length < minPasswordLength} onClick={() => void create()}><UserPlus aria-hidden size={14} />{t("users.createUser")}</button></>}>
      {createdLogin ? <div className="form-stack" ref={loginDetails}>
        <label className="form-field">{t("auth.username")}<input readOnly value={createdLogin.username} /></label>
        <div className="form-field">
          <label htmlFor="created-user-password">{t("users.initialPassword")}</label>
          <span className="password-generator">
            <input id="created-user-password" readOnly value={passwordVisible ? createdLogin.password : "••••••••"} />
            <button type="button" onClick={() => setPasswordVisible(!passwordVisible)}>
              {passwordVisible ? <EyeOff size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
              {t(passwordVisible ? "auth.hidePassword" : "auth.showPassword")}
            </button>
          </span>
        </div>
        {copyFailed && <p className="error" role="alert">{t("users.loginDetailsCopyFailed")}</p>}
      </div> : <>
        {formError && <p className="error" role="alert">{formError}</p>}<fieldset className="admin-user-form form-stack" disabled={mutationBusy}><label className="form-field">{t("auth.username")}<input value={createForm.username} onChange={(e) => setCreateForm({ ...createForm, username: e.target.value })} /></label><label className="form-field">{t("users.displayName")}<input value={createForm.displayName} onChange={(e) => setCreateForm({ ...createForm, displayName: e.target.value })} /></label><div className="form-field"><div className="user-password-heading"><label htmlFor="new-user-password">{t("users.initialPassword")}</label><InfoPopover content={t("users.addDescription")} /></div><span className="password-generator"><input id="new-user-password" minLength={minPasswordLength} autoComplete="new-password" value={createForm.password} onChange={(e) => setCreateForm({ ...createForm, password: e.target.value })} /><button type="button" title={t("users.generatePassword")} onClick={() => setCreateForm({ ...createForm, password: randomPassword() })}><Dices size={15} />{t("users.randomPassword")}</button></span><small className="field-hint">{t("auth.passwordMinimum", { count: minPasswordLength })}</small></div><label className="form-field">{t("users.role")}<select value={createForm.role} onChange={(e) => setCreateForm({ ...createForm, role: e.target.value as "user" | "admin" })}><option value="user">{t("common.user")}</option><option value="admin">{t("common.admin")}</option></select></label><label className="checkbox-field"><input type="checkbox" checked={createForm.canCreateProjects || createForm.role === "admin"} disabled={createForm.role === "admin"} onChange={(e) => setCreateForm({ ...createForm, canCreateProjects: e.target.checked })} /> {t("users.allowCreate")}</label></fieldset>
      </>}
    </Modal>
    <Modal className="management-dialog" open={Boolean(resetTarget)} title={t("users.resetPassword")} description={t("users.resetDescription", { username: resetTarget?.username ?? "" })} onOpenChange={(open) => { if (!open && !mutationBusy) setResetTarget(null); }} footer={<><button className="icon-button" disabled={mutationBusy} onClick={() => setResetTarget(null)}><X aria-hidden size={14} />{t("common.cancel")}</button><button className="primary icon-button" disabled={mutationBusy || resetValue.length < minPasswordLength} onClick={() => void resetPassword()}><KeyRound aria-hidden size={14} />{t("users.reset")}</button></>}>
      {formError && <p className="error" role="alert">{formError}</p>}<label className="form-field">{t("auth.newPassword")}<span className="password-generator"><input disabled={mutationBusy} autoFocus minLength={minPasswordLength} autoComplete="new-password" value={resetValue} onChange={(e) => setResetValue(e.target.value)} /><button type="button" disabled={mutationBusy} onClick={() => setResetValue(randomPassword())}><Dices size={15} />{t("users.randomPassword")}</button></span><small className="field-hint">{t("auth.passwordMinimum", { count: minPasswordLength })}</small></label>
    </Modal>
    <Modal className="management-dialog" open={Boolean(deleteTarget)} title={t("users.deleteTitle")} description={t("users.deleteDescription", { username: deleteTarget?.username ?? "" })} onOpenChange={(open) => { if (!open && !deleting) { setDeleteTarget(null); setDeleteError(""); } }} footer={<><button className="icon-button" disabled={deleting} onClick={() => { setDeleteTarget(null); setDeleteError(""); }}><X aria-hidden size={14} />{t("common.cancel")}</button><button className="danger icon-button" disabled={deleting} aria-busy={deleting} onClick={() => void remove()}>{deleting ? <LoaderCircle className="spin" aria-hidden size={14} /> : <Trash2 aria-hidden size={14} />}{deleting ? t("common.loading") : t("users.deleteTitle")}</button></>}>
      <>{deleteError && <p className="error dialog-error">{deleteError}</p>}<fieldset className="choice-group" disabled={deleting}><legend>{t("users.ownedChoice", { count: deleteTarget?.ownedProjects ?? 0 })}</legend><label><input type="radio" checked={!deleteProjects} onChange={() => setDeleteProjects(false)} /> {t("users.transferProjects")}</label><label><input type="radio" checked={deleteProjects} onChange={() => setDeleteProjects(true)} /> {t("users.deleteProjects")}</label></fieldset></>
    </Modal>
    <ConfirmDialog
      open={Boolean(pendingSetting)}
      title={t(`userConfirmations.${pendingSetting?.setting ?? "demote"}Title`)}
      description={t(`userConfirmations.${pendingSetting?.setting ?? "demote"}Description`, { username: pendingSetting?.target.username ?? "" })}
      confirmLabel={t(`userConfirmations.${pendingSetting?.setting ?? "demote"}Confirm`)}
      danger={pendingSetting?.setting !== "promote" && pendingSetting?.setting !== "allowProjectCreation"}
      busy={pendingSettingBusy}
      error={pendingSettingError}
      onCancel={() => { if (!pendingSettingBusy) { setPendingSetting(null); setPendingSettingError(""); } }}
      onConfirm={() => void applyRestrictedSetting()}
    />
  </section>;
}
