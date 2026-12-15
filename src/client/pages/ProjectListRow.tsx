import type { TFunction } from "i18next";
import { AtSign, MessageSquare } from "lucide-react";
import { ProjectIconAvatar } from "../projectIcons";
import type { Project, User } from "../types";
import { ProjectActionMenu } from "./ProjectActionMenu";
import { captureDeletionHeight } from "../useDeletionTransitions";
import { TagMarquee } from "../TagMarquee";
import { ProjectPermissionBadge } from "./ProjectPermissionBadge";

export { projectInitial } from "../projectIcons";

export function ProjectListRow({
  project,
  removing = false,
  onRemovalEnd,
  currentUser,
  archiveBusy,
  menuOpen,
  t,
  formatCreatedDate,
  formatUpdatedTime,
  formatExactTime,
  onOpenProject,
  onOpenMention,
  onToggleMenu,
  onCloseMenu,
  onAssignTags,
  onRename,
  onDuplicate,
  favorite, onFavorite, onArchive,
  onTransfer,
  onDelete,
  onChooseIcon
}: {
  project: Project;
  removing?: boolean;
  onRemovalEnd?: () => void;
  currentUser: User;
  archiveBusy: boolean;
  menuOpen: boolean;
  t: TFunction;
  formatCreatedDate: (value: string) => string;
  formatUpdatedTime: (value: string) => string;
  formatExactTime: (value: string) => string;
  onOpenProject: () => void;
  onOpenMention: () => void;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  onAssignTags: () => void;
  onRename: () => void;
  onDuplicate: () => void;
  favorite?: boolean;
  onFavorite?: () => void;
  onArchive: () => void;
  onTransfer: () => void;
  onDelete: () => void;
  onChooseIcon: () => void;
}) {
  const ownerName = project.ownerDisplayName ?? project.ownerUsername ?? t("projects.deletedUser");
  const modifiedBy = project.lastModifiedDisplayName ?? project.lastModifiedUsername ?? t("projects.deletedUser");
  const openLabel = t("projects.openProject", { project: project.name });
  const mentions = project.unreadMentionCount ?? 0;
  const unresolved = project.unresolvedCommentCount ?? 0;
  const totalComments = project.commentCount ?? unresolved;
  const mentionsLabel = mentions > 0 ? t("projects.unreadMentionsTooltip", { count: mentions }) : "";
  const unresolvedLabel = unresolved > 0 ? t("projects.unresolvedCount", { count: unresolved }) : "";

  return <article
    ref={removing ? captureDeletionHeight : undefined}
    inert={removing ? true : undefined}
    aria-hidden={removing ? true : undefined}
    className={`project-card project-list-row${project.ownerId === currentUser.id ? " owned-project" : ""}${menuOpen ? " project-list-menu-open" : ""}${removing ? " deletion-exit" : ""}`}
    onAnimationEnd={(event) => { if (event.target === event.currentTarget && removing) onRemovalEnd?.(); }}
    onClick={(event) => {
      // Buttons and links handle their own clicks. Layout gaps belong to the row.
      if (event.target instanceof Element && !event.target.closest("button, a")) onOpenProject();
    }}
  >
    <ProjectIconAvatar
      icon={project.icon}
      color={project.iconColor}
      projectName={project.name}
      title={project.name}
      editable={project.permission === "owner"}
      editLabel={t("projectIcons.change")}
      onEdit={onChooseIcon}
      className="project-list-avatar"
    />
    <span className="project-list-summary">
      <span className="project-list-title-line">
        <button type="button" className="project-list-cell-open project-list-summary-open" onClick={onOpenProject} aria-label={openLabel}>
          <strong className="project-list-title" title={project.name}>{project.name}</strong>
          <ProjectPermissionBadge permission={project.permission} t={t} />
        </button>
        {(mentions > 0 || unresolved > 0) && <span className="project-list-activity">
          {mentions > 0 && <button type="button" className="project-activity-action" title={mentionsLabel} aria-label={mentionsLabel} onClick={onOpenMention}>
            <span className="project-mentions-badge"><AtSign aria-hidden size={10} /><span>{mentions}</span></span>
          </button>}
          {unresolved > 0 && <button type="button" className="project-activity-action" aria-label={unresolvedLabel}
            title={t("projects.unresolvedCommentsTooltip", { count: totalComments, unresolved, total: totalComments })} onClick={onOpenProject}>
            <span className="project-comments-badge unresolved">
              <MessageSquare aria-hidden size={10} />
              <span className="project-list-unresolved-label">{unresolvedLabel}</span>
              <span className="project-list-unresolved-count" aria-hidden="true">{unresolved}</span>
            </span>
          </button>}
        </span>}
      </span>
      {(favorite || project.tags?.length > 0) && <button type="button" className="project-list-cell-open project-list-tags-open" tabIndex={-1} onClick={onOpenProject} aria-label={openLabel}>
        <TagMarquee className="project-list-tags">{favorite && <span className="tag project-star" title={t("ui.favorites")} aria-label={t("ui.favorites")}>★</span>}
          {project.tags.map((tag) => <span className={`tag tag-${tag.color}`} key={tag.id} title={tag.name}>
          <span className="tag-dot" aria-hidden="true" /><span className="tag-label">{tag.name}</span>
        </span>)}</TagMarquee>
      </button>}
    </span>
    <button type="button" className="project-list-cell-open project-list-owner" onClick={onOpenProject} title={project.ownerUsername ? `@${project.ownerUsername}` : undefined} aria-label={t("projects.openProject", { project: project.name })}>
      <span className="sr-only">{t("projects.owner")}: </span>
      <span className="project-list-owner-name">{ownerName}</span>
    </button>
    <button type="button" className="project-list-cell-open project-list-created" onClick={onOpenProject} title={formatExactTime(project.createdAt)} aria-label={t("projects.openProject", { project: project.name })}>
      <span className="sr-only">{t("projects.created")}: </span>
      <time dateTime={project.createdAt}>{formatCreatedDate(project.createdAt)}</time>
    </button>
    <button type="button" className="project-list-cell-open project-list-modified" onClick={onOpenProject} title={formatExactTime(project.updatedAt)} aria-label={t("projects.openProject", { project: project.name })}>
      <span className="sr-only">{t("projects.modified")}: </span>
      <time dateTime={project.updatedAt}>{formatUpdatedTime(project.updatedAt)}</time>
      <small>{t("projects.byUser", { user: modifiedBy })}</small>
    </button>
    <ProjectActionMenu
      variant="list"
      project={project}
      currentUser={currentUser}
      archiveBusy={archiveBusy}
      menuOpen={menuOpen}
      t={t}
      onToggleMenu={onToggleMenu}
      onCloseMenu={onCloseMenu}
      onAssignTags={onAssignTags}
      onRename={onRename}
      onDuplicate={onDuplicate}
      favorite={favorite} onFavorite={onFavorite}
      onArchive={onArchive}
      onTransfer={onTransfer}
      onDelete={onDelete}
    />
  </article>;
}
