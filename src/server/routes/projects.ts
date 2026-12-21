import type { ProjectDeletionCleanup } from "../projectDeletionCleanup.js";
import fs from "node:fs";
import path from "node:path";
import { randomInt, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { currentUser, requireUser } from "../auth.js";
import { maxCollaborativeFileBytes, type CollaborationService } from "../collaboration.js";
import { isEngine, type Config } from "../config.js";
import type { DatabaseConnection, ProjectRow, UserRow } from "../db.js";
import {
  createProjectFiles,
  duplicateProjectFiles,
  isMissingPathError,
  outputRoot,
  removeProjectDirectory,
  resolveSourcePath,
  safeRelativePath,
  sourceRoot
} from "../files.js";
import type { HistoryReason } from "../history.js";
import { apiError, contentDisposition, httpError } from "../http.js";
import { DEFAULT_TEX_FMT_CONFIG, MAX_TEX_FMT_CONFIG_LENGTH } from "../../shared/texFmt.js";
import { isMainDocumentCandidate } from "../latexRoot.js";
import { lucideIconSvg, resolveLucideIconName } from "../lucideIcons.js";
import { isProjectIconColor, projectIconColors } from "../../shared/projectIcons.js";
import type { LatexCompletionService } from "../latexCompletion.js";
import type { ProjectMutationCoordinator } from "../projectMutations.js";
import type { ProjectOutlineService } from "../projectOutline.js";
import { accessibleProject, canEdit } from "../projects.js";
import { ProjectPreviewService } from "../projectPreview.js";
import { writeProjectArchive } from "../archive.js";
import { extractProjectZip, ZipValidationError } from "../zip.js";
import { ProjectTemplateCache } from "../projectTemplateCache.js";
import { HarperLintSupersededError, HarperUnavailableError, type HarperService } from "../harper.js";
import { ChktexLintSupersededError, ChktexUnavailableError, type ChktexService } from "../chktex.js";
import { supportsChktexChecks, supportsWritingChecks } from "../../shared/writingChecks.js";
import { unreadMentionCountsForProjects } from "../commentMentions.js";
import { DEFAULT_PROJECT_PAGE_SIZE, type ProjectActivityScope, type ProjectCatalogCounts, type ProjectOwnershipScope, type ProjectSourcePreview } from "../../shared/projectCatalog.js";
import {
  commentsSummaryForProject,
  commentsSummaryForProjects,
  dictionaryWord,
  escapeLikePattern,
  now,
  ProjectTag,
  projectJson,
  requireProjectOwnerPermission,
  tagColors,
  tagsForProject,
  tagsForProjects,
  text
} from "./projectShared.js";

interface ProjectCatalogRouteContext {
  projectDeletionCleanup: ProjectDeletionCleanup;
  config: Config;
  db: DatabaseConnection;
  collaboration: CollaborationService;
  projectMutations: ProjectMutationCoordinator;
  latexCompletions: LatexCompletionService;
  projectOutlines: ProjectOutlineService;
  harper: HarperService;
  chktex: ChktexService;
  recordHistory: (projectId: string, userId: string | null, reason: HistoryReason, paths?: readonly string[]) => unknown;
}

const clientIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Register project catalog, metadata, archive, dictionary, tag, export, and deletion routes. */
export function registerProjectCatalogRoutes(app: FastifyInstance, context: ProjectCatalogRouteContext): void {
  const { config, db, collaboration, projectMutations, latexCompletions, projectOutlines, harper, chktex, recordHistory } = context;
  const projectPreviews = new ProjectPreviewService(config);
  const templateCache = new ProjectTemplateCache(path.join(config.dataDir, "tmp", "template-cache"), config.maxUploadBytes);
  const addProject = db.prepare(`INSERT INTO projects
    (id, owner_id, last_modified_by, name, main_file, latexmkrc, engine, icon, icon_color, chktex_enabled, tex_fmt_config, created_at, updated_at)
    VALUES (@id, @owner_id, @last_modified_by, @name, @main_file, @latexmkrc, @engine, @icon, @icon_color, @chktex_enabled, @tex_fmt_config, @created_at, @updated_at)`);
  const randomIconColor = () => projectIconColors[randomInt(projectIconColors.length)]!;
  const requireProjectCreator = (request: FastifyRequest): UserRow => {
    const creator = currentUser(request, db, true);
    if (!creator) throw httpError(401, "AUTH_REQUIRED");
    if (creator.must_change_password) throw httpError(403, "PASSWORD_CHANGE_REQUIRED");
    if (creator.role !== "admin" && !creator.can_create_projects) throw httpError(403, "PROJECT_CREATE_FORBIDDEN");
    return creator;
  };

  /** Both uploaded archives and template URLs use the same project import. */
  const importArchive = async (request: FastifyRequest, user: UserRow, name: string, archive: Buffer, signal?: AbortSignal): Promise<ProjectRow> => {
    signal?.throwIfAborted();
    const project: ProjectRow = {
      id: randomUUID(), owner_id: user.id, last_modified_by: user.id, name: text(name, 120),
      main_file: "", latexmkrc: null, engine: config.defaultEngine, icon: null, icon_color: randomIconColor(),
      chktex_enabled: 0, tex_fmt_config: DEFAULT_TEX_FMT_CONFIG, created_at: now(), updated_at: now()
    };
    try {
      fs.mkdirSync(sourceRoot(config, project.id), { recursive: true, mode: 0o700 });
      fs.mkdirSync(outputRoot(config, project.id), { recursive: true, mode: 0o700 });
      const extracted = await extractProjectZip(archive, sourceRoot(config, project.id), config.maxUploadBytes);
      project.main_file = extracted.mainFile;
      // There is no await between the final cancellation/permission checks
      // and the database commit.
      signal?.throwIfAborted();
      requireProjectCreator(request);
      addProject.run(project);
    } catch (error) {
      try { removeProjectDirectory(config, project.id); }
      catch (cleanupError) { request.log.error({ err: cleanupError, projectId: project.id }, "Failed to clean up project import"); }
      throw error;
    }
    recordHistory(project.id, user.id, "initial");
    return project;
  };

  // Advanced project icons are served as cacheable SVG masks. The browser
  // therefore does not have to bundle Lucide's entire icon catalogue merely
  // because an owner selected an icon outside the curated picker.
  app.get("/api/project-icons/:name", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { name } = request.params as { name: string };
    const svg = await lucideIconSvg(name);
    if (!svg) return apiError(reply, 404, "PROJECT_ICON_INVALID");
    return reply
      .header("Cache-Control", "private, max-age=604800")
      .type("image/svg+xml; charset=utf-8")
      .send(svg);
  });

  app.get("/api/tags", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const tags = db.prepare("SELECT id, name, color FROM user_tags WHERE user_id = ? ORDER BY name COLLATE NOCASE").all(user.id);
    return { tags };
  });

  /**
   * Return the current user's tag catalog together with usage counts.  This is
   * intentionally separate from /api/tags: the lightweight catalog is loaded
   * with every project-list refresh, while counts are only needed by the tag
   * management dialog.
   */
  app.get("/api/tags/management", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const rows = db.prepare(`SELECT tag.id, tag.name, tag.color, COUNT(link.project_id) AS project_count
      FROM user_tags tag
      LEFT JOIN user_project_tag_links link ON link.tag_id = tag.id
      WHERE tag.user_id = ?
      GROUP BY tag.id
      ORDER BY tag.name COLLATE NOCASE`).all(user.id) as Array<ProjectTag & { project_count: number }>;
    return {
      tags: rows.map(({ id, name, color, project_count }) => ({
        id,
        name,
        color,
        projectCount: Number(project_count) || 0
      }))
    };
  });

  app.post("/api/tags", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const body = (request.body ?? {}) as { name?: unknown; color?: unknown };
    const name = text(body.name, 32);
    const color = tagColors.includes(body.color as typeof tagColors[number])
      ? body.color as typeof tagColors[number] : "gray";
    const tag: ProjectTag = { id: randomUUID(), name, color };
    const createdAt = now();
    if (db.prepare("SELECT 1 FROM user_tags WHERE user_id = ? AND name = ?").get(user.id, tag.name)) {
      return apiError(reply, 409, "TAG_NAME_EXISTS");
    }
    db.prepare("INSERT INTO user_tags (id, name, color, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(tag.id, tag.name, tag.color, user.id, createdAt, createdAt);
    return reply.code(201).send({ tag });
  });

  app.patch("/api/tags/:tagId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { tagId } = request.params as { tagId: string };
    const body = (request.body ?? {}) as { name?: unknown; color?: unknown };
    const name = text(body.name, 32);
    const color = tagColors.includes(body.color as typeof tagColors[number])
      ? body.color as typeof tagColors[number] : "gray";
    const existing = db.prepare("SELECT id FROM user_tags WHERE id = ? AND user_id = ?").get(tagId, user.id);
    if (!existing) return apiError(reply, 404, "TAG_NOT_FOUND");
    if (db.prepare("SELECT 1 FROM user_tags WHERE user_id = ? AND name = ? AND id <> ?").get(user.id, name, tagId)) {
      return apiError(reply, 409, "TAG_NAME_EXISTS");
    }
    db.prepare("UPDATE user_tags SET name = ?, color = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .run(name, color, now(), tagId, user.id);
    return { tag: { id: tagId, name, color } satisfies ProjectTag };
  });

  app.delete("/api/tags/:tagId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { tagId } = request.params as { tagId: string };
    const tag = db.prepare(`SELECT tag.id, COUNT(link.project_id) AS project_count
      FROM user_tags tag
      LEFT JOIN user_project_tag_links link ON link.tag_id = tag.id
      WHERE tag.id = ? AND tag.user_id = ?
      GROUP BY tag.id`).get(tagId, user.id) as { id: string; project_count: number } | undefined;
    if (!tag) return apiError(reply, 404, "TAG_NOT_FOUND");
    // Foreign-key cascading removes only this user's project/tag links. The
    // projects and their source files are deliberately left untouched.
    db.prepare("DELETE FROM user_tags WHERE id = ? AND user_id = ?").run(tag.id, user.id);
    return { deletedId: tag.id, projectCount: Number(tag.project_count) || 0 };
  });

  app.get("/api/projects", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const query = request.query as { activity?: string; archived?: string; page?: string; pageSize?: string; search?: string; tag?: string; sort?: string; favorites?: string; scope?: string; previews?: string };
    const scope: ProjectOwnershipScope = query.scope === "owned" || query.scope === "shared" ? query.scope : "all";
    const requestedPage = Number.parseInt(query.page ?? "1", 10);
    const page = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const requestedPageSize = Number.parseInt(query.pageSize ?? String(DEFAULT_PROJECT_PAGE_SIZE), 10);
    const pageSize = Math.min(100, Math.max(1, Number.isFinite(requestedPageSize) && requestedPageSize > 0 ? requestedPageSize : DEFAULT_PROJECT_PAGE_SIZE));
    const search = typeof query.search === "string" ? query.search.trim() : "";
    const activity: ProjectActivityScope = query.activity === "all" || query.activity === "active" || query.activity === "archived"
      ? query.activity
      : query.archived === "1" || query.archived === "true" ? "archived"
        : query.archived === "0" || query.archived === "false" || !search ? "active" : "all";
    const tagId = typeof query.tag === "string" ? query.tag.trim() : "";
    const sortColumn = query.sort === "created" ? "p.created_at" : "p.updated_at";
    const isFavorite = "EXISTS (SELECT 1 FROM project_favorites f WHERE f.project_id = p.id AND f.user_id = :userId)";
    const isArchived = "EXISTS (SELECT 1 FROM user_project_archives archive WHERE archive.project_id = p.id AND archive.user_id = :userId)";
    const archiveCondition = activity === "all" ? "1" : activity === "archived" ? isArchived : `NOT ${isArchived}`;
    const from = `FROM projects p JOIN users owner ON owner.id = p.owner_id
      LEFT JOIN users modifier ON modifier.id = p.last_modified_by
      LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = :userId`;
    const conditions = ["(p.owner_id = :userId OR pm.user_id = :userId)"];
    // Status badges describe the whole ownership category, before search and tags.
    const activityCounts = db.prepare(`SELECT ${isArchived} AS archived, p.owner_id = :userId AS owned,
      COUNT(DISTINCT p.id) AS count
      ${from} WHERE ${conditions[0]} GROUP BY archived, owned`).all({ userId: user.id }) as Array<{ archived: number; owned: number; count: number }>;
    const activeCounts: ProjectCatalogCounts = { all: 0, owned: 0, shared: 0 };
    const archivedCounts: ProjectCatalogCounts = { all: 0, owned: 0, shared: 0 };
    for (const row of activityCounts) {
      const counts = row.archived ? archivedCounts : activeCounts;
      counts[row.owned ? "owned" : "shared"] = row.count;
      counts.all += row.count;
    }
    const params: Record<string, string | number> = { userId: user.id };
    if (search) {
      conditions.push("(p.name LIKE :search ESCAPE '\\' OR owner.username LIKE :search ESCAPE '\\' OR owner.display_name LIKE :search ESCAPE '\\')");
      params.search = `%${escapeLikePattern(search)}%`;
    }
    if (tagId) {
      conditions.push(`EXISTS (
        SELECT 1 FROM user_project_tag_links tag_link
        JOIN user_tags tag ON tag.id = tag_link.tag_id
        WHERE tag_link.project_id = p.id AND tag.user_id = :userId AND tag.id = :tagId
      )`);
      params.tagId = tagId;
    }
    if (query.favorites === "1") conditions.push(isFavorite);
    const where = `WHERE ${conditions.join(" AND ")}`;
    const ownershipCondition = scope === "all" ? "" : ` AND p.owner_id ${scope === "owned" ? "=" : "<>"} :userId`;
    // Tab badges span both archive states; pagination counts only visible rows.
    const { total, ...counts } = db.prepare(`SELECT COUNT(DISTINCT p.id) AS "all",
      COUNT(DISTINCT CASE WHEN p.owner_id = :userId THEN p.id END) AS owned,
      COUNT(DISTINCT CASE WHEN p.owner_id <> :userId THEN p.id END) AS shared,
      COUNT(DISTINCT CASE WHEN ${archiveCondition}${ownershipCondition} THEN p.id END) AS total
      ${from} ${where}`).get(params) as ProjectCatalogCounts & { total: number };
    const scopedWhere = `${where} AND ${archiveCondition}${ownershipCondition}`;
    const totalPages = Math.ceil(total / pageSize);
    const currentPage = totalPages === 0 ? 1 : Math.min(page, totalPages);
    const rowsParams = { ...params, limit: pageSize, offset: (currentPage - 1) * pageSize };
    const select = `SELECT DISTINCT p.*,
      ${isArchived} AS archived, ${isFavorite} AS favorite,
      CASE WHEN p.owner_id = :userId THEN 'owner' ELSE pm.permission END AS permission,
      owner.username AS owner_username, owner.display_name AS owner_display_name,
      modifier.username AS last_modified_username, modifier.display_name AS last_modified_display_name,
      (SELECT COUNT(*) FROM project_members members WHERE members.project_id = p.id AND members.user_id <> p.owner_id) AS shared_member_count`;
    const rows = db.prepare(`${select} ${from} ${scopedWhere}
      ORDER BY ${sortColumn} DESC, p.name COLLATE NOCASE ASC, p.id
      LIMIT :limit OFFSET :offset`).all(rowsParams);
    const projects = rows as unknown as Array<ProjectRow & { permission: string; archived: number; favorite: number }>;
    const projectIds = projects.map((project) => project.id);
    const projectTags = tagsForProjects(db, projectIds, user.id);
    const commentsSummaries = commentsSummaryForProjects(db, projectIds);
    const unreadMentionCounts = unreadMentionCountsForProjects(db, projectIds, user.id);
    const previews = new Map<string, ProjectSourcePreview | null>();
    if (query.previews === "1") await Promise.all(projects.map(async (project) => {
      previews.set(project.id, await projectPreviews.read(project.id, project.main_file));
    }));
    return {
      projects: projects.map((project) => ({ ...projectJson(
        project,
        projectTags.get(project.id) ?? [],
        commentsSummaries.get(project.id),
        unreadMentionCounts.get(project.id) ?? 0
      ), favorite: Boolean(project.favorite), ...(previews.has(project.id) ? { preview: previews.get(project.id) } : {}) })),
      pagination: { page: currentPage, pageSize, total, totalPages },
      counts,
      activeCounts,
      archivedCounts
    };
  });

  app.post("/api/projects", async (request, reply) => {
    const user = requireProjectCreator(request);
    const body = request.body as Record<string, unknown>;
    if (body?.templateUrl !== undefined) {
      // Validate the name before starting a potentially slow download.
      const name = text(body.name, 120);
      const controller = new AbortController();
      const disconnect = () => { if (!reply.raw.writableEnded) controller.abort(); };
      reply.raw.once("close", disconnect);
      if (reply.raw.destroyed) disconnect();
      try {
        const template = await templateCache.download(body.templateUrl, controller.signal);
        controller.signal.throwIfAborted();
        // Downloading may take time; do not create after access was revoked.
        const creator = requireProjectCreator(request);
        const project = await importArchive(request, creator, name, template.archive, controller.signal);
        if (!template.cached) void templateCache.store(body.templateUrl, template);
        return reply.code(201).send({ project: projectJson({
          ...project, permission: "owner", owner_username: creator.username, owner_display_name: creator.display_name,
          last_modified_username: creator.username, last_modified_display_name: creator.display_name
        }) });
      } catch (error) {
        if (controller.signal.aborted) return reply.hijack();
        if (error instanceof ZipValidationError) return apiError(reply, 400, error.code, error.details);
        throw error;
      } finally {
        reply.raw.off("close", disconnect);
      }
    }
    const project: ProjectRow = {
      id: randomUUID(), owner_id: user.id, last_modified_by: user.id, name: text(body?.name, 120),
      main_file: "main.tex", latexmkrc: null, engine: config.defaultEngine, icon: null, icon_color: randomIconColor(),
      chktex_enabled: 0, tex_fmt_config: DEFAULT_TEX_FMT_CONFIG, created_at: now(), updated_at: now()
    };
    createProjectFiles(config, project.id);
    try {
      addProject.run(project);
    } catch (error) {
      removeProjectDirectory(config, project.id);
      throw error;
    }
    recordHistory(project.id, user.id, "initial");
    return reply.code(201).send({ project: projectJson({
      ...project, permission: "owner", owner_username: user.username, owner_display_name: user.display_name,
      last_modified_username: user.username, last_modified_display_name: user.display_name
    }) });
  });

  app.post("/api/projects/import", async (request, reply) => {
    const user = requireProjectCreator(request);
    const part = await request.file();
    if (!part || !part.filename.toLowerCase().endsWith(".zip")) {
      return apiError(reply, 400, "ZIP_ONLY");
    }
    const query = request.query as { name?: string };
    const fallbackName = path.basename(part.filename, path.extname(part.filename));
    const name = text(query.name || fallbackName, 120);
    let project: ProjectRow;
    try {
      const archive = await part.toBuffer();
      requireProjectCreator(request);
      project = await importArchive(request, user, name, archive);
    } catch (error) {
      if (error instanceof ZipValidationError) return apiError(reply, 400, error.code, error.details);
      throw error;
    }
    return reply.code(201).send({ project: projectJson({
      ...project, permission: "owner", owner_username: user.username, owner_display_name: user.display_name,
      last_modified_username: user.username, last_modified_display_name: user.display_name
    }) });
  });

  app.post("/api/projects/:id/duplicate", async (request, reply) => {
    const user = requireProjectCreator(request);
    const { id } = request.params as { id: string };
    const initialSource = accessibleProject(db, id, user);
    if (!initialSource) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const body = request.body as { name?: unknown } | undefined;
    const explicitName = typeof body?.name === "string" && body.name.trim() ? text(body.name, 120) : null;
    const projectId = randomUUID();
    const checkSource = () => {
      const current = accessibleProject(db, id, requireProjectCreator(request));
      if (!current) throw httpError(404, "PROJECT_NOT_FOUND");
      return current;
    };
    let project: ProjectRow;
    try {
      // Duplicate the source tree only after flushing the live Yjs room and
      // while a short source barrier prevents autosave from changing files
      // between directory entries. Read source settings inside the same barrier
      // so main_file and compiler configuration stay aligned with copied files.
      project = await projectMutations.runConsistentRead(id, async () => {
        const current = checkSource();
        const timestamp = now();
        const duplicated: ProjectRow = {
          id: projectId, owner_id: user.id, last_modified_by: user.id,
          name: explicitName ?? text(`${current.name.slice(0, 115)} (1)`, 120),
          main_file: current.main_file, latexmkrc: current.latexmkrc, engine: current.engine, icon: current.icon, icon_color: current.icon_color,
          chktex_enabled: current.chktex_enabled, tex_fmt_config: current.tex_fmt_config, created_at: timestamp, updated_at: timestamp
        };
        await duplicateProjectFiles(config, id, projectId);
        return duplicated;
      }, {
        preflight: () => { checkSource(); }
      });
      checkSource();
      addProject.run(project);
    } catch (error) {
      removeProjectDirectory(config, projectId);
      throw error;
    }
    recordHistory(project.id, user.id, "initial");
    return reply.code(201).send({ project: projectJson({
      ...project, permission: "owner", owner_username: user.username, owner_display_name: user.display_name,
      last_modified_username: user.username, last_modified_display_name: user.display_name
    }) });
  });

  app.get("/api/projects/:id", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    return {
      project: projectJson(
        project,
        tagsForProject(db, id, user.id),
        commentsSummaryForProject(db, id)
      )
    };
  });

  /** Project icons are shared metadata, so only the project owner can change them. */
  app.patch("/api/projects/:id/icon", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project || project.permission !== "owner") return apiError(reply, 403, "PROJECT_OWNER_ONLY");
    const body = (request.body ?? {}) as { icon?: unknown; iconColor?: unknown };
    if (body.icon === undefined && body.iconColor === undefined) return apiError(reply, 400, "PROJECT_ICON_INVALID");
    let icon = project.icon;
    let iconColor = project.icon_color;
    if (body.icon !== undefined) {
      icon = body.icon === null ? null : resolveLucideIconName(body.icon);
      if (body.icon !== null && !icon) return apiError(reply, 400, "PROJECT_ICON_INVALID");
    }
    if (body.iconColor !== undefined) {
      const color = typeof body.iconColor === "string" && body.iconColor.startsWith("#") ? body.iconColor.toLowerCase() : body.iconColor;
      if (!isProjectIconColor(color)) return apiError(reply, 400, "PROJECT_ICON_COLOR_INVALID");
      iconColor = color;
    }
    const updated = db.prepare("UPDATE projects SET icon = ?, icon_color = ?, updated_at = ?, last_modified_by = ? WHERE id = ? AND owner_id = ?")
      .run(icon, iconColor, now(), user.id, id, user.id);
    if (!updated.changes) return apiError(reply, 403, "PROJECT_OWNER_ONLY");
    return {
      project: projectJson(
        accessibleProject(db, id, user)!,
        tagsForProject(db, id, user.id),
        commentsSummaryForProject(db, id)
      )
    };
  });

  app.put("/api/projects/:id/favorite", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    db.prepare(`INSERT OR IGNORE INTO project_favorites (user_id, project_id, created_at) VALUES (?, ?, ?)`)
      .run(user.id, id, now());
    return { ok: true, favorite: true };
  });

  app.delete("/api/projects/:id/favorite", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    db.prepare("DELETE FROM project_favorites WHERE user_id = ? AND project_id = ?").run(user.id, id);
    return { ok: true, favorite: false };
  });

  app.put("/api/projects/:id/archive", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    db.prepare(`INSERT OR IGNORE INTO user_project_archives (user_id, project_id, archived_at) VALUES (?, ?, ?)`)
      .run(user.id, id, now());
    return { ok: true, archived: true };
  });

  app.delete("/api/projects/:id/archive", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    db.prepare("DELETE FROM user_project_archives WHERE user_id = ? AND project_id = ?").run(user.id, id);
    return { ok: true, archived: false };
  });

  app.get("/api/projects/:id/dictionary", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const rows = db.prepare(`SELECT word FROM project_dictionary_words
      WHERE project_id = ? ORDER BY word COLLATE NOCASE`).all(id) as Array<{ word: string }>;
    return { words: rows.map((row) => row.word) };
  });

  app.get("/api/projects/:id/spellcheck/status", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    reply.header("Cache-Control", "no-store");
    return { available: await harper.isAvailable() };
  });

  app.post("/api/projects/:id/spellcheck", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (!accessibleProject(db, id, user)) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const body = request.body as { path?: unknown; source?: unknown; clientId?: unknown; sequence?: unknown } | undefined;
    const source = body?.source;
    const sourcePath = body?.path;
    const clientId = body?.clientId;
    const sequence = body?.sequence;
    if (typeof source !== "string" || typeof sourcePath !== "string") {
      return apiError(reply, 400, "SPELLCHECK_SOURCE_INVALID");
    }
    if (clientId === undefined || sequence === undefined) return apiError(reply, 409, "CLIENT_UPDATE_REQUIRED");
    if (typeof clientId !== "string" || !clientIdPattern.test(clientId)
      || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) {
      return apiError(reply, 400, "SPELLCHECK_SOURCE_INVALID");
    }
    if (Buffer.byteLength(source, "utf8") > maxCollaborativeFileBytes(config)) {
      return apiError(reply, 413, "SPELLCHECK_SOURCE_TOO_LARGE");
    }
    let filePath: string;
    try {
      filePath = safeRelativePath(sourcePath);
    } catch {
      return apiError(reply, 400, "SPELLCHECK_SOURCE_INVALID");
    }
    // Bibliography files are structured reference data rather than prose.
    if (!supportsWritingChecks(filePath)) return { lints: [] };
    // A login session is shared by browser tabs. Pair the authenticated user
    // with the page-local client ID so each new editor can replace only its
    // own obsolete waiting work.
    const lane = `${id}\0${user.id}\0${clientId}\0${filePath}`;
    const controller = new AbortController();
    const disconnect = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once("close", disconnect);
    if (reply.raw.destroyed) disconnect();
    try {
      return { lints: await harper.lint(source, filePath, lane, sequence, controller.signal) };
    } catch (error) {
      if (controller.signal.aborted) return reply.hijack();
      if (error instanceof HarperLintSupersededError) {
        return apiError(reply, 409, "SPELLCHECK_SUPERSEDED");
      }
      // A missing optional command is an expected fallback condition. Keep it
      // out of normal logs while preserving diagnostics for an actual failure.
      if (error instanceof HarperUnavailableError) request.log.debug({ projectId: id }, "Host Harper CLI unavailable; using browser fallback");
      else request.log.error({ err: error, projectId: id }, "Harper writing check failed");
      return apiError(reply, 503, "HARPER_UNAVAILABLE");
    } finally {
      reply.raw.off("close", disconnect);
    }
  });

  app.post("/api/projects/:id/chktex", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const body = request.body as { path?: unknown; source?: unknown; clientId?: unknown; sequence?: unknown } | undefined;
    const source = body?.source;
    const sourcePath = body?.path;
    const clientId = body?.clientId;
    const sequence = body?.sequence;
    if (typeof source !== "string" || typeof sourcePath !== "string") return apiError(reply, 400, "CHK_TEX_SOURCE_INVALID");
    if (clientId === undefined || sequence === undefined) return apiError(reply, 409, "CLIENT_UPDATE_REQUIRED");
    if (typeof clientId !== "string" || !clientIdPattern.test(clientId)
      || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence <= 0) {
      return apiError(reply, 400, "CHK_TEX_SOURCE_INVALID");
    }
    if (!project.chktex_enabled) return { issues: [], disabled: true };
    if (Buffer.byteLength(source, "utf8") > maxCollaborativeFileBytes(config)) {
      return apiError(reply, 413, "CHK_TEX_SOURCE_TOO_LARGE");
    }
    let filePath: string;
    try {
      filePath = safeRelativePath(sourcePath);
    } catch {
      return apiError(reply, 400, "CHK_TEX_SOURCE_INVALID");
    }
    if (!supportsChktexChecks(filePath)) return { issues: [] };
    const lane = `${id}\0${user.id}\0${clientId}\0${filePath}`;
    const controller = new AbortController();
    const disconnect = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.once("close", disconnect);
    if (reply.raw.destroyed) disconnect();
    try {
      return { issues: await chktex.lint(source, filePath, lane, sequence, controller.signal) };
    } catch (error) {
      if (controller.signal.aborted) return reply.hijack();
      if (error instanceof ChktexLintSupersededError) return apiError(reply, 409, "CHK_TEX_SUPERSEDED");
      if (error instanceof ChktexUnavailableError) {
        request.log.debug({ projectId: id }, "Optional ChkTeX command unavailable");
      } else {
        request.log.error({ err: error, projectId: id }, "ChkTeX writing check failed");
      }
      return apiError(reply, 503, "CHK_TEX_UNAVAILABLE");
    } finally {
      reply.raw.off("close", disconnect);
    }
  });

  app.post("/api/projects/:id/dictionary", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    if (!canEdit(project)) return apiError(reply, 403, "DICTIONARY_EDIT_FORBIDDEN");
    const body = request.body as { word?: unknown } | undefined;
    const word = dictionaryWord(body?.word);
    db.prepare(`INSERT OR IGNORE INTO project_dictionary_words (project_id, word, created_by, created_at)
      VALUES (?, ?, ?, ?)`).run(id, word, user.id, now());
    collaboration.signalDictionary(id);
    const words = db.prepare(`SELECT word FROM project_dictionary_words
      WHERE project_id = ? ORDER BY word COLLATE NOCASE`).all(id) as Array<{ word: string }>;
    return reply.code(201).send({ word, words: words.map((row) => row.word) });
  });

  app.delete("/api/projects/:id/dictionary/:word", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, word: rawWord } = request.params as { id: string; word: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    if (!canEdit(project)) return apiError(reply, 403, "DICTIONARY_EDIT_FORBIDDEN");
    const word = dictionaryWord(rawWord);
    db.prepare("DELETE FROM project_dictionary_words WHERE project_id = ? AND word = ?").run(id, word);
    collaboration.signalDictionary(id);
    const words = db.prepare(`SELECT word FROM project_dictionary_words
      WHERE project_id = ? ORDER BY word COLLATE NOCASE`).all(id) as Array<{ word: string }>;
    return { words: words.map((row) => row.word) };
  });

  app.patch("/api/projects/:id", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const project = accessibleProject(db, id, user);
    if (!project || project.permission !== "owner") return apiError(reply, 403, "PROJECT_OWNER_ONLY");
    const body = request.body as Record<string, unknown>;
    return await projectMutations.runWrite(id, async () => {
      const currentProject = accessibleProject(db, id, user);
      if (!currentProject || currentProject.permission !== "owner") {
        return apiError(reply, 403, "PROJECT_OWNER_ONLY");
      }
      if (body.expectedSettings !== undefined) {
        if (!body.expectedSettings || typeof body.expectedSettings !== "object" || Array.isArray(body.expectedSettings)) {
          return apiError(reply, 400, "REQUEST_INVALID");
        }
        const expected = body.expectedSettings as Record<string, unknown>;
        const currentSettings = {
          name: currentProject.name, mainFile: currentProject.main_file, engine: currentProject.engine,
          latexmkrc: currentProject.latexmkrc, chktexEnabled: Boolean(currentProject.chktex_enabled),
          texFmtConfig: currentProject.tex_fmt_config
        };
        for (const field of Object.keys(currentSettings) as Array<keyof typeof currentSettings>) {
          if (Object.hasOwn(body, field) && (!Object.hasOwn(expected, field) || expected[field] !== currentSettings[field])) {
            return apiError(reply, 409, "PROJECT_SETTINGS_CONFLICT");
          }
        }
      }
      const name = typeof body.name === "string" ? text(body.name, 120) : currentProject.name;
      let mainFile = currentProject.main_file;
      if (body.mainFile !== undefined) {
        if (typeof body.mainFile !== "string" || !body.mainFile.trim()) {
          return apiError(reply, 400, "MAIN_FILE_INVALID");
        }
        mainFile = safeRelativePath(body.mainFile);
      }
      let engine = currentProject.engine;
      if (body.engine !== undefined && body.engine !== engine) {
        if (!isEngine(body.engine)) return apiError(reply, 400, "REQUEST_INVALID");
        if (!config.allowedEngines.includes(body.engine)) return apiError(reply, 422, "LATEX_ENGINE_UNAVAILABLE", { engine: body.engine });
        engine = body.engine;
      }
      const chktexEnabled = typeof body.chktexEnabled === "boolean" ? body.chktexEnabled : Boolean(currentProject.chktex_enabled);
      let texFmtConfig = currentProject.tex_fmt_config;
      if (body.texFmtConfig !== undefined) {
        if (typeof body.texFmtConfig !== "string" || body.texFmtConfig.length > MAX_TEX_FMT_CONFIG_LENGTH) {
          return apiError(reply, 400, "REQUEST_INVALID");
        }
        texFmtConfig = body.texFmtConfig;
      }
      const latexmkrc = body.latexmkrc === null || body.latexmkrc === ""
        ? null
        : typeof body.latexmkrc === "string" ? safeRelativePath(body.latexmkrc) : currentProject.latexmkrc;
      if (!mainFile.toLocaleLowerCase().endsWith(".tex")) {
        return apiError(reply, 400, "MAIN_FILE_INVALID", { path: mainFile });
      }
      const mainFileAbsolute = resolveSourcePath(config, id, mainFile);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.statSync(mainFileAbsolute);
      } catch (error) {
        if (isMissingPathError(error)) {
          return apiError(reply, 400, "MAIN_FILE_NOT_FOUND", { path: mainFile });
        }
        throw error;
      }
      if (!stat.isFile()) {
        return apiError(reply, 400, "MAIN_FILE_INVALID", { path: mainFile });
      }
      if (body.mainFile !== undefined && !await isMainDocumentCandidate(config, id, mainFile)) {
        return apiError(reply, 400, "MAIN_DOCUMENT_INVALID", { path: mainFile });
      }
      if (latexmkrc && !config.allowProjectLatexmkrc) return apiError(reply, 400, "LATEXMKRC_DISABLED");
      if (latexmkrc) {
        const rcAbsolute = resolveSourcePath(config, id, latexmkrc);
        let rcStat: fs.Stats | null = null;
        try {
          rcStat = fs.statSync(rcAbsolute);
        } catch (error) {
          if (isMissingPathError(error)) {
            return apiError(reply, 400, "LATEXMKRC_NOT_FOUND", { path: latexmkrc });
          }
          throw error;
        }
        if (!rcStat.isFile()) {
          return apiError(reply, 400, "LATEXMKRC_INVALID", { path: latexmkrc });
        }
      }
      const chktexSettingChanged = Boolean(currentProject.chktex_enabled) !== chktexEnabled;
      const texFmtConfigChanged = currentProject.tex_fmt_config !== texFmtConfig;
      const engineChanged = currentProject.engine !== engine;
      db.prepare("UPDATE projects SET name = ?, main_file = ?, latexmkrc = ?, engine = ?, chktex_enabled = ?, tex_fmt_config = ?, updated_at = ?, last_modified_by = ? WHERE id = ?")
        .run(name, mainFile, latexmkrc, engine, chktexEnabled ? 1 : 0, texFmtConfig, now(), user.id, id);
      if (chktexSettingChanged || texFmtConfigChanged || engineChanged) collaboration.signalCompilerSettings(id);
      // Project-wide discussion order follows the configured document, even
      // for coauthors editing another file with the review drawer already open.
      if (mainFile !== currentProject.main_file) collaboration.signalComments(id);
      recordHistory(id, user.id, "settings", []);
      return {
        project: projectJson(
          accessibleProject(db, id, user)!,
          tagsForProject(db, id, user.id),
          commentsSummaryForProject(db, id)
        )
      };
    }, { preflight: () => { requireProjectOwnerPermission(db, id, user); } });
  });

  app.post("/api/projects/:id/tags", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const body = request.body as { tagId?: unknown };
    if (typeof body.tagId !== "string" || !db.prepare("SELECT 1 FROM user_tags WHERE id = ? AND user_id = ?").get(body.tagId, user.id)) {
      return apiError(reply, 404, "TAG_NOT_FOUND");
    }
    db.prepare("INSERT OR IGNORE INTO user_project_tag_links (project_id, tag_id, created_at) VALUES (?, ?, ?)")
      .run(id, body.tagId, now());
    const tags = tagsForProject(db, id, user.id);
    return reply.code(201).send({
      tags,
      project: projectJson(
        accessibleProject(db, id, user)!,
        tags,
        commentsSummaryForProject(db, id)
      )
    });
  });

  app.delete("/api/projects/:id/tags/:tagId", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id, tagId } = request.params as { id: string; tagId: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    db.prepare(`DELETE FROM user_project_tag_links WHERE tag_id = ? AND project_id = ?
      AND EXISTS (SELECT 1 FROM user_tags WHERE id = ? AND user_id = ?)`)
      .run(tagId, id, tagId, user.id);
    const tags = tagsForProject(db, id, user.id);
    return {
      tags,
      project: projectJson(
        accessibleProject(db, id, user)!,
        tags,
        commentsSummaryForProject(db, id)
      )
    };
  });

  app.get("/api/projects/:id/download", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    const temporaryDirectory = path.join(config.dataDir, "tmp");
    const temporaryArchive = path.join(temporaryDirectory, `project-${id}-${randomUUID()}.zip`);
    try {
      await fs.promises.mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
      await projectMutations.runConsistentRead(id, () => writeProjectArchive(config, id, temporaryArchive), {
        preflight: () => {
          const current = accessibleProject(db, id, user);
          if (!current) throw httpError(404, "PROJECT_NOT_FOUND");
        }
      });
    } catch (error) {
      await fs.promises.rm(temporaryArchive, { force: true }).catch(() => undefined);
      throw error;
    }
    const filename = `${project.name}.zip`;
    reply.header("Content-Type", "application/zip");
    reply.header("Content-Disposition", contentDisposition(filename, "attachment"));
    const stream = fs.createReadStream(temporaryArchive);
    const cleanup = () => { void fs.promises.rm(temporaryArchive, { force: true }).catch(() => undefined); };
    stream.once("close", cleanup);
    stream.once("error", cleanup);
    return reply.send(stream);
  });

  app.delete("/api/projects/:id", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const project = accessibleProject(db, id, user);
    if (!project) return apiError(reply, 404, "PROJECT_NOT_FOUND");
    if (project.permission !== "owner") return apiError(reply, 403, "PROJECT_DELETE_FORBIDDEN");
    await projectMutations.runExclusive(id, "project deletion", () => {
      db.transaction(() => {
        context.projectDeletionCleanup.enqueue(id);
        db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      })();
      latexCompletions.invalidate(id);
      projectOutlines.invalidate(id);
    }, { flush: false, preserveRoomOnRollback: true, preflight: () => { requireProjectOwnerPermission(db, id, user); } });
    // Cleanup reacquires the exclusive lock and retries on sharing violations.
    await context.projectDeletionCleanup.clean(id);
    return { ok: true };
  });
}
