import type { FastifyInstance } from "fastify";
import path from "node:path";
import { requireUser } from "../auth.js";
import type { CollaborationService } from "../collaboration.js";
import type { Config } from "../config.js";
import type { DatabaseConnection, UserRow } from "../db.js";
import type { ProjectGitService } from "../git.js";
import type { HistoryReason } from "../history.js";
import { apiError, httpError } from "../http.js";
import type { ProjectMutationCoordinator } from "../projectMutations.js";
import { accessibleProject } from "../projects.js";
import { supplyOlderGitFigures } from "../gitDiffTree.js";
import { renderSnapshotDiff } from "../snapshotDiff.js";
import { defaultSnapshotDiffStyle, isSnapshotDiffStyle } from "../../shared/snapshotDiff.js";
import type { DifferencePdfJobs } from "./differencePdf.js";
import {
  projectTextSnapshot,
  reanchorProjectSnapshot,
  requireActiveUser,
  touchProject
} from "./projectShared.js";

interface ProjectGitRouteContext {
  config: Config;
  db: DatabaseConnection;
  collaboration: CollaborationService;
  projectMutations: ProjectMutationCoordinator;
  projectGit: ProjectGitService;
  differencePdfJobs: DifferencePdfJobs;
  recordHistory: (projectId: string, userId: string | null, reason: HistoryReason, paths?: readonly string[]) => unknown;
}

/** Register owner-only local Git and GitHub backup routes. */
export function registerProjectGitRoutes(app: FastifyInstance, context: ProjectGitRouteContext): void {
  const { config, db, collaboration, projectMutations, projectGit, recordHistory } = context;

  const requireGitOwner = (projectId: string, user: UserRow) => {
    requireActiveUser(db, user);
    const project = accessibleProject(db, projectId, user);
    if (!project) throw httpError(404, "PROJECT_NOT_FOUND");
    if (project.owner_id !== user.id) throw httpError(403, "PROJECT_OWNER_ONLY");
    return project;
  };
  const recordGitFile = (id: string, user: UserRow) => (file: { path: string; content: string }) => {
    touchProject(db, id, user.id);
    collaboration.updateFile(id, file.path, file.content, user.id);
    recordHistory(id, user.id, "file", [file.path]);
  };

  app.get("/api/projects/:id/git", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    return await projectMutations.runConsistentRead(id, async () => {
      return { status: await projectGit.status(requireGitOwner(id, user)) };
    }, { preflight: () => { requireGitOwner(id, user); } });
  });

  app.get("/api/account/github", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    return { status: projectGit.githubAccountStatus(user.id) };
  });

  app.put("/api/account/github", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const body = request.body as { token?: unknown };
    if (typeof body.token !== "string") return apiError(reply, 400, "GIT_TOKEN_INVALID");
    return { status: await projectGit.configureUserToken(user.id, body.token) };
  });

  app.put("/api/account/github/identity", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const body = request.body as { username?: unknown; email?: unknown };
    if (typeof body.username !== "string" || typeof body.email !== "string") {
      return apiError(reply, 400, "GIT_IDENTITY_INVALID");
    }
    return { status: projectGit.updateGitIdentity(user.id, body.username, body.email) };
  });

  app.delete("/api/account/github", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    return { status: projectGit.removeUserToken(user.id) };
  });

  app.post("/api/projects/:id/git/init", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const preflight = () => {
      const project = requireGitOwner(id, user);
      if (collaboration.isMaintaining(id)) throw httpError(409, "PROJECT_BUSY");
      return project;
    };
    return await projectMutations.runWrite(id, async () => {
      const project = requireGitOwner(id, user);
      await projectGit.initialize(project, recordGitFile(id, user));
      return { status: await projectGit.status(project) };
    }, { preflight });
  });

  app.post("/api/projects/:id/git/repository", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const body = request.body as { name?: unknown; private?: unknown };
    if (typeof body.name !== "string") return apiError(reply, 400, "GIT_REPOSITORY_NAME_INVALID");
    const repositoryName = body.name.trim();
    return await projectMutations.runWrite(id, async () => {
      return { status: await projectGit.createGitHubRepository(requireGitOwner(id, user), repositoryName, body.private !== false, recordGitFile(id, user)) };
    }, { preflight: () => { requireGitOwner(id, user); } });
  });

  app.post("/api/projects/:id/git/commit", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    const body = request.body as { message?: unknown; tag?: unknown } | undefined;
    if (body?.tag !== undefined && typeof body.tag !== "string") return apiError(reply, 400, "GIT_TAG_INVALID");
    const tag = typeof body?.tag === "string" ? body.tag : undefined;
    return await projectMutations.runConsistentRead(id, async () => {
      const project = requireGitOwner(id, user);
      const result = await projectGit.commit(project, user, typeof body?.message === "string" ? body.message : "", tag);
      return reply.code(201).send({ ...result, status: await projectGit.status(project) });
    }, { preflight: () => { requireGitOwner(id, user); } });
  });

  app.post("/api/projects/:id/git/push", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    if (collaboration.isMaintaining(id)) return apiError(reply, 409, "PROJECT_BUSY");
    return await projectMutations.runSerialized(id, async () => {
      const project = requireGitOwner(id, user);
      return { status: await projectGit.push(project) };
    }, { flush: false, preflight: () => { requireGitOwner(id, user); } });
  });

  app.get("/api/projects/:id/git/history", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    return await projectMutations.runConsistentRead(id, async () => {
      return { commits: await projectGit.history(requireGitOwner(id, user)) };
    }, { preflight: () => { requireGitOwner(id, user); } });
  });

  app.get("/api/projects/:id/git/diff", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const { revision } = request.query as { revision?: string };
    return await projectMutations.runConsistentRead(id, async () => {
      const project = requireGitOwner(id, user);
      return projectGit.diff(project, revision);
    }, { preflight: () => { requireGitOwner(id, user); } });
  });

  app.get("/api/projects/:id/git/tags", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const preflight = () => requireGitOwner(id, user);
    return await projectMutations.runSnapshot(id, async () => ({ tags: await projectGit.diffTags(preflight()) }), { preflight });
  });

  app.post("/api/projects/:id/git/diff-pdf", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    const preflight = () => requireGitOwner(id, user);
    preflight();
    const body = request.body as { tagA?: unknown; tagB?: unknown; style?: unknown } | undefined;
    const isTag = (value: unknown): value is { name: string; sha: string } => {
      if (!value || typeof value !== "object" || !("name" in value) || !("sha" in value)) return false;
      return typeof value.name === "string" && value.name.length > 0 && value.name.length <= 1024
        && typeof value.sha === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value.sha);
    };
    const tagA = body?.tagA;
    const tagB = body?.tagB;
    const style = body?.style === undefined ? defaultSnapshotDiffStyle : body.style;
    if (!isTag(tagA) || !isTag(tagB) || tagA.name === tagB.name || !isSnapshotDiffStyle(style)) {
      return apiError(reply, 400, "REQUEST_INVALID");
    }
    return await context.differencePdfJobs.send(request, reply, user.id, "git-tag-diff.pdf", preflight, async (root, signal) => {
      const [before, after] = await projectMutations.runSnapshot(id, () => {
        signal.throwIfAborted();
        return projectGit.materializeDiffTags(preflight(), tagA, tagB, root, signal);
      }, { preflight });
      preflight();
      return await renderSnapshotDiff(config, root, before, after, style, signal,
        (destination, imageSignal) => supplyOlderGitFigures(before, path.join(root, "old"), destination, imageSignal));
    });
  });

  app.post("/api/projects/:id/git/checkout", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    requireGitOwner(id, user);
    const body = request.body as { revision?: unknown; force?: unknown };
    if (body.revision !== null && typeof body.revision !== "string") return apiError(reply, 400, "GIT_REVISION_INVALID");
    const revisionInput = body.revision === null ? null : body.revision as string;
    return await projectMutations.runExclusive(id, "Git checkout", async () => {
      const currentProject = requireGitOwner(id, user);
      recordHistory(id, user.id, "checkpoint");
      const before = projectTextSnapshot(config, id);
      const revision = await projectGit.checkout(currentProject, revisionInput, body.force === true);
      reanchorProjectSnapshot(db, id, before, projectTextSnapshot(config, id));
      touchProject(db, id, user.id);
      recordHistory(id, user.id, "git");
      return { revision, status: await projectGit.status(currentProject) };
    }, { preflight: () => { requireGitOwner(id, user); } });
  });

  app.post("/api/projects/:id/git/discard", async (request, reply) => {
    const user = requireUser(request, reply, db);
    if (!user) return;
    const { id } = request.params as { id: string };
    requireGitOwner(id, user);
    return await projectMutations.runExclusive(id, "Git restore", async () => {
      const currentProject = requireGitOwner(id, user);
      recordHistory(id, user.id, "checkpoint");
      const before = projectTextSnapshot(config, id);
      await projectGit.discardChanges(currentProject);
      reanchorProjectSnapshot(db, id, before, projectTextSnapshot(config, id));
      touchProject(db, id, user.id);
      recordHistory(id, user.id, "git");
      return { status: await projectGit.status(currentProject) };
    }, { preflight: () => { requireGitOwner(id, user); } });
  });
}
