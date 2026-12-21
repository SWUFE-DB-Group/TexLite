import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import type { Config } from "./config.js";
import type { DatabaseConnection, ProjectRow, UserRow } from "./db.js";
import { assertGitAvailable } from "./environment.js";
import { assertNoSourceSymlinks, sourceRoot, symbolicLinkError } from "./files.js";
import { httpError } from "./http.js";
import { afterProcessStop, detachedProcessGroup, spawnOwnedCommand, stopProcessTree } from "./processTree.js";
import { MAX_GIT_TAG_BYTES, type GitCommit, type GitCommitResult, type GitIdentity, type GitTagVersion, type ProjectGitDiff, type ProjectGitStatus } from "../shared/gitProtocol.js";
import { materializeGitDiffTree } from "./gitDiffTree.js";
export type { GitCommit, GitIdentity, ProjectGitStatus } from "../shared/gitProtocol.js";

const MAX_COMMAND_OUTPUT = 8 * 1024 * 1024;
const MAX_DIFF_OUTPUT = 1024 * 1024;
const MAX_DIFF_UNTRACKED_FILES = 100;
// Conflict recovery copies are local safety artifacts, never backup content.
const backupPaths = [".", ":(top,exclude).texlite-agent-conflicts"];
const latexGitignore = {
  path: ".gitignore",
  content: `# LaTeX and latexmk build files
*.aux
*.fdb_latexmk
*.fls
*.log
*.lof
*.lot
*.out
*.toc
*.synctex
*.synctex.gz
*.dvi
*.xdv

# Bibliography and index build files
*.bcf
*.blg
*.run.xml
*.idx
*.ilg
*.ind

# Beamer and minted build files
*.nav
*.snm
*.vrb
_minted*/

# Local files
.DS_Store
Thumbs.db

# Ignore the contents, so Git can still apply TexLite's directory exclusion
# when an external command previously force-staged a recovery copy.
/.texlite-agent-conflicts/**
`
};

interface GitSettingsRow {
  project_id: string;
  remote_url: string | null;
  repository_name: string | null;
  repository_html_url: string | null;
  default_branch: string;
  created_at: string;
  updated_at: string;
}

interface UserGitHubSettingsRow {
  user_id: string;
  token_ciphertext: string | null;
  github_login: string | null;
  git_username: string | null;
  git_email: string | null;
  created_at: string;
  updated_at: string;
}

interface RepositoryAttempt {
  repository_name: string;
  attempt_id: string;
  private: number;
  align_unborn: number;
}

interface GitHubRepository {
  name?: unknown;
  owner?: { login?: unknown };
  description?: unknown;
  private?: unknown;
  clone_url?: unknown;
  html_url?: unknown;
  default_branch?: unknown;
}

export interface GitHubAccountStatus {
  tokenConfigured: boolean;
  githubLogin: string | null;
  /** Effective commit author identity, including account defaults. */
  gitUsername: string;
  gitEmail: string;
}

interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

type GitHubFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class ProjectGitService {
  private gitAvailability: Promise<void> | null = null;

  constructor(
    private readonly config: Config,
    private readonly db: DatabaseConnection,
    private readonly githubFetch: GitHubFetch = fetch
  ) {}

  async status(project: ProjectRow): Promise<ProjectGitStatus> {
    await this.ensureGitAvailable();
    assertNoSourceSymlinks(this.config, project.id);
    const settings = this.settings(project.id);
    const account = this.userSettings(project.owner_id);
    const attempt = !settings?.remote_url && account?.github_login
      ? this.latestRepositoryAttempt(project, account.github_login) : undefined;
    const pendingRepository = attempt ? { name: attempt.repository_name, isPrivate: Boolean(attempt.private) } : null;
    const commitIdentity = this.identityForUser(project.owner_id);
    const root = sourceRoot(this.config, project.id);
    if (!this.gitDirectoryExists(root)) return {
      initialized: false,
      tokenConfigured: Boolean(account?.token_ciphertext),
      githubLogin: account?.github_login ?? null,
      remoteUrl: settings?.remote_url ?? null,
      repositoryName: settings?.repository_name ?? null,
      repositoryHtmlUrl: settings?.repository_html_url ?? null,
      pendingRepository,
      defaultBranch: null,
      branch: null,
      dirty: false,
      restorable: false,
      changedFiles: 0,
      ahead: 0,
      latestCommit: null,
      commitIdentity
    };
    const porcelain = (await this.git(root, ["status", "--porcelain=v1", "--untracked-files=all", "--", ...backupPaths])).stdout.trim();
    const branch = await this.currentBranch(root);
    const latestResult = await this.git(root, ["log", "-1", "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s"], [128]);
    const upstreamResult = branch && settings?.remote_url
      ? await this.git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], [128])
      : null;
    // A newly initialized backup repository has no upstream until its first
    // push. In that case, every local commit is pending for the remote.
    const aheadRevision = upstreamResult?.code === 0 ? "@{upstream}..HEAD" : "HEAD";
    const aheadResult = upstreamResult ? await this.git(root, ["rev-list", "--count", aheadRevision], [128]) : null;
    return {
      initialized: true,
      tokenConfigured: Boolean(account?.token_ciphertext),
      githubLogin: account?.github_login ?? null,
      // A local origin can already exist even when the binding transaction
      // failed. Only project metadata confirms a complete binding.
      remoteUrl: settings?.remote_url ?? null,
      repositoryName: settings?.repository_name ?? null,
      repositoryHtmlUrl: settings?.repository_html_url ?? null,
      pendingRepository,
      defaultBranch: branch ?? await this.detachedBackupBranch(root, settings?.default_branch),
      branch,
      dirty: Boolean(porcelain),
      restorable: porcelain.split("\n").some((line) => Boolean(line) && !line.startsWith("??")),
      changedFiles: porcelain ? porcelain.split("\n").length : 0,
      ahead: aheadResult?.code === 0 ? Number.parseInt(aheadResult.stdout.trim(), 10) || 0 : 0,
      latestCommit: latestResult.code === 0 ? parseCommit(latestResult.stdout.trim()) : null,
      commitIdentity
    };
  }

  githubAccountStatus(userId: string): GitHubAccountStatus {
    const settings = this.userSettings(userId);
    const identity = this.identityForUser(userId);
    return {
      tokenConfigured: Boolean(settings?.token_ciphertext),
      githubLogin: settings?.github_login ?? null,
      gitUsername: identity.name,
      gitEmail: identity.email
    };
  }

  updateGitIdentity(userId: string, usernameInput: string, emailInput: string): GitHubAccountStatus {
    const username = usernameInput.trim();
    const email = emailInput.trim();
    const controlCharacter = /\p{Cc}/u;
    if (!username || username.length > 100 || controlCharacter.test(username) || /[<>]/.test(username)
      || !email || email.length > 254 || controlCharacter.test(email) || !/^[^\s<>@]+@[^\s<>@]+$/.test(email)) {
      throw httpError(400, "GIT_IDENTITY_INVALID");
    }
    const timestamp = new Date().toISOString();
    this.db.prepare(`INSERT INTO user_github_settings (user_id, git_username, git_email, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        git_username = excluded.git_username, git_email = excluded.git_email, updated_at = excluded.updated_at`)
      .run(userId, username, email, timestamp, timestamp);
    return this.githubAccountStatus(userId);
  }

  async configureUserToken(userId: string, tokenInput: string): Promise<GitHubAccountStatus> {
    const token = tokenInput.trim();
    if (token.length < 20 || token.length > 500) throw httpError(400, "GIT_TOKEN_INVALID");
    const account = await this.githubRequest<{ login?: unknown }>(token, "/user", { method: "GET" });
    if (typeof account.login !== "string" || !account.login) throw httpError(502, "GIT_ACCOUNT_INVALID");
    const timestamp = new Date().toISOString();
    this.db.prepare(`INSERT INTO user_github_settings
      (user_id, token_ciphertext, github_login, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET token_ciphertext = excluded.token_ciphertext,
        github_login = excluded.github_login, updated_at = excluded.updated_at`)
      .run(userId, encryptToken(this.config, token), account.login, timestamp, timestamp);
    return this.githubAccountStatus(userId);
  }

  removeUserToken(userId: string): GitHubAccountStatus {
    // Keep the row so a separately configured commit identity survives
    // disconnecting GitHub.
    this.db.prepare(`UPDATE user_github_settings
      SET token_ciphertext = NULL, github_login = NULL, updated_at = ? WHERE user_id = ?`)
      .run(new Date().toISOString(), userId);
    return this.githubAccountStatus(userId);
  }

  /** Set up local history without contacting GitHub or changing an existing repository. */
  async initialize(project: ProjectRow, onFileAdded: (file: typeof latexGitignore) => void): Promise<void> {
    const root = sourceRoot(this.config, project.id);
    assertNoSourceSymlinks(this.config, project.id);
    if (this.gitDirectoryExists(root)) return;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    await this.git(root, ["init"]);
    await this.initializeBranch(root, "main");
    try {
      fs.writeFileSync(path.join(root, latexGitignore.path), latexGitignore.content,
        { encoding: "utf8", mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return;
      throw error;
    }
    onFileAdded(latexGitignore);
  }

  async createGitHubRepository(project: ProjectRow, name: string, isPrivate: boolean,
    onFileAdded: (file: typeof latexGitignore) => void): Promise<ProjectGitStatus> {
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(name) || name === "." || name === "..") throw httpError(400, "GIT_REPOSITORY_NAME_INVALID");
    await this.ensureGitAvailable();
    const account = this.requireUserTokenSettings(project.owner_id);
    const settings = this.settings(project.id);
    if (settings?.remote_url) throw httpError(409, "GIT_REMOTE_ALREADY_CONFIGURED");
    const login = account.github_login;
    if (!login) throw httpError(409, "GIT_TOKEN_NOT_CONFIGURED");
    const prior = this.db.prepare(`SELECT * FROM project_git_repository_attempts
      WHERE project_id = ? AND owner_id = ? AND github_login = ? AND repository_name = ?`)
      .get(project.id, project.owner_id, login, name) as RepositoryAttempt | undefined;
    if (prior && Boolean(prior.private) !== isPrivate) {
      // Never substitute an older visibility choice for this request, even
      // if there's no remote repository yet. No GitHub call has been made.
      throw httpError(409, "GIT_REPOSITORY_VISIBILITY_CONFLICT", {
        pendingRepository: { name: prior.repository_name, isPrivate: Boolean(prior.private) }
      });
    }
    const token = decryptToken(this.config, account.token_ciphertext!);
    const root = sourceRoot(this.config, project.id);
    assertNoSourceSymlinks(this.config, project.id);
    const initialized = this.gitDirectoryExists(root);
    let branch = initialized
      ? await this.currentBranch(root) ?? await this.detachedBackupBranch(root, settings?.default_branch)
      : "main";
    if (!branch) throw httpError(409, "GIT_BACKUP_BRANCH_NOT_FOUND");

    this.ensureProjectSettings(project.id);
    const attempt: RepositoryAttempt = prior ?? {
      repository_name: name, attempt_id: randomUUID(), private: Number(isPrivate),
      align_unborn: Number(!initialized || Boolean(this.latestRepositoryAttempt(project, login)?.align_unborn))
    };
    if (!prior) {
      // Publish the attempt before contacting GitHub. If the create
      // succeeds but its response or the bind is lost, the marker lets
      // us distinguish our repository from an unrelated name collision.
      this.db.prepare(`INSERT INTO project_git_repository_attempts
        (project_id, owner_id, github_login, repository_name, attempt_id, private, align_unborn)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(project.id, project.owner_id, login, name, attempt.attempt_id, attempt.private, attempt.align_unborn);
    }
    await this.initialize(project, onFileAdded);
    const currentRemote = await this.git(root, ["remote", "get-url", "origin"], [2]);

    const marker = `[TexLite backup ${attempt.attempt_id}]`;
    let repository = prior ? await this.githubRequest<GitHubRepository | null>(token,
      `/repos/${encodeURIComponent(login)}/${encodeURIComponent(attempt.repository_name)}`, { method: "GET" }, { notFound: null }) : null;
    if (repository && (typeof repository.description !== "string" || !repository.description.endsWith(marker)
      || typeof repository.owner?.login !== "string" || repository.owner.login.toLowerCase() !== login.toLowerCase()
      || typeof repository.name !== "string" || repository.name.toLowerCase() !== name.toLowerCase()
      || repository.private !== isPrivate)) {
      throw httpError(409, "GIT_REPOSITORY_NAME_TAKEN");
    }
    repository ??= await this.githubRequest<GitHubRepository>(token, "/user/repos", {
      method: "POST",
      body: JSON.stringify({ name: attempt.repository_name, private: isPrivate, auto_init: false,
        description: `Backup of ${project.name} ${marker}` })
    });
    const { clone_url: cloneUrl, html_url: htmlUrl, name: repositoryName } = repository;
    if (typeof cloneUrl !== "string" || typeof htmlUrl !== "string" || repository.private !== isPrivate) {
      throw httpError(502, "GIT_REPOSITORY_RESPONSE_INVALID");
    }
    const remoteBranch = typeof repository.default_branch === "string" && repository.default_branch
      ? repository.default_branch : "main";
    // Align only the placeholder branch we created, never an existing
    // branch with commits (including work committed between retries).
    if (attempt.align_unborn && branch === "main" && remoteBranch !== branch
      && await this.currentBranch(root) === branch
      && (await this.git(root, ["rev-parse", "--verify", "HEAD"], [128])).code !== 0) {
      await this.initializeBranch(root, remoteBranch);
      branch = remoteBranch;
    }
    if (currentRemote.code === 0) await this.git(root, ["remote", "set-url", "origin", cloneUrl]);
    else await this.git(root, ["remote", "add", "origin", cloneUrl]);
    this.db.transaction(() => {
      this.db.prepare(`UPDATE project_git_settings SET remote_url = ?, repository_name = ?,
        repository_html_url = ?, default_branch = ?, updated_at = ? WHERE project_id = ?`)
        .run(cloneUrl, typeof repositoryName === "string" ? repositoryName : name,
          htmlUrl, branch, new Date().toISOString(), project.id);
      this.db.prepare("DELETE FROM project_git_repository_attempts WHERE project_id = ?").run(project.id);
    })();
    return this.status(project);
  }

  async commit(project: ProjectRow, owner: UserRow, messageInput: string, tagInput = ""): Promise<GitCommitResult> {
    const message = messageInput.trim();
    const tag = tagInput.trim();
    if (!message || message.length > 300) throw httpError(400, "GIT_COMMIT_MESSAGE_INVALID");
    const root = this.requireRepository(project.id);
    assertNoSourceSymlinks(this.config, project.id);
    if (!await this.currentBranch(root)) throw httpError(409, "GIT_DETACHED_HEAD");
    if (tag) await this.checkNewTag(root, tag);
    await this.git(root, ["add", "--all", "--", ...backupPaths]);
    const staged = await this.git(root, ["diff", "--cached", "--quiet", "--", ...backupPaths], [1]);
    if (staged.code === 0) throw httpError(409, "GIT_NO_CHANGES");
    const identity = this.identityForUser(owner.id);
    // GIT_AUTHOR_* / GIT_COMMITTER_* take precedence over -c configuration.
    // Pin them to the saved identity so a host-level environment cannot
    // replace the author shown in the UI or on GitHub.
    const identityEnvironment = {
      ...process.env,
      GIT_AUTHOR_NAME: identity.name,
      GIT_AUTHOR_EMAIL: identity.email,
      GIT_COMMITTER_NAME: identity.name,
      GIT_COMMITTER_EMAIL: identity.email
    };
    await this.git(root, [
      "-c", `user.name=${identity.name}`,
      "-c", `user.email=${identity.email}`,
      "-c", "commit.gpgSign=false",
      "-c", "core.hooksPath=/dev/null",
      "commit", "--only", "-m", message, "--", ...backupPaths
    ], [], identityEnvironment);
    const result = await this.git(root, ["log", "-1", "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s"]);
    const commit = parseCommit(result.stdout.trim());
    if (tag) {
      try {
        // --follow-tags only sends annotated tags, not lightweight refs.
        await this.git(root, ["tag", "--annotate", "--no-sign", "--message", message, "--", tag, commit.sha], [], identityEnvironment);
      } catch {
        // A concurrent host-side Git operation or storage failure can still
        // block tag creation. Report the commit we made; never rewind it.
        return { commit, tagFailed: tag };
      }
      commit.tags = [tag];
    }
    return { commit };
  }

  private async checkNewTag(root: string, tag: string): Promise<void> {
    if (Buffer.byteLength(tag) > MAX_GIT_TAG_BYTES || tag === "HEAD" || tag.startsWith("-") || tag.includes("\0")
      || (await this.git(root, ["check-ref-format", `refs/tags/${tag}`], [1])).code !== 0) {
      throw httpError(400, "GIT_TAG_INVALID");
    }
    const candidate = tag.toLowerCase();
    const refs = (await this.git(root, ["for-each-ref", "--format=%(refname:strip=2)", "refs/tags"])).stdout;
    if (refs.split(/\r?\n/).some((name) => {
      const existing = name.toLowerCase();
      return existing === candidate || existing.startsWith(`${candidate}/`) || candidate.startsWith(`${existing}/`);
    })) throw httpError(409, "GIT_TAG_EXISTS", { tag });
  }

  async push(project: ProjectRow): Promise<ProjectGitStatus> {
    const account = this.requireUserTokenSettings(project.owner_id);
    if (!this.settings(project.id)?.remote_url) throw httpError(409, "GIT_REMOTE_NOT_CONFIGURED");
    const root = this.requireRepository(project.id);
    assertNoSourceSymlinks(this.config, project.id);
    const head = await this.git(root, ["rev-parse", "--verify", "HEAD"], [128]);
    if (head.code !== 0) throw httpError(409, "GIT_NO_COMMIT");
    const branch = await this.currentBranch(root);
    if (!branch) throw httpError(409, "GIT_DETACHED_HEAD");
    const token = decryptToken(this.config, account.token_ciphertext!);
    await this.git(root, ["push", "--follow-tags", "--set-upstream", "origin", `HEAD:refs/heads/${branch}`], [], this.authEnvironment(token));
    return this.status(project);
  }

  async history(project: ProjectRow): Promise<GitCommit[]> {
    const root = this.requireRepository(project.id);
    const branch = await this.currentBranch(root) ?? await this.detachedBackupBranch(root, this.settings(project.id)?.default_branch);
    if (!branch) return [];
    const result = await this.git(root, ["log", "-n", "100", "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s", `refs/heads/${branch}`, "--"], [128]);
    if (result.code !== 0 || !result.stdout.trim()) return [];
    const commits = result.stdout.trim().split("\n").map(parseCommit);
    const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
    const tags = (await this.git(root, ["for-each-ref",
      "--format=%(objecttype)%00%(objectname)%00%(*objecttype)%00%(*objectname)%00%(refname:strip=2)", "refs/tags"])).stdout;
    for (const line of tags.split(/\r?\n/)) {
      const [type, sha, targetType, targetSha, name] = line.split("\0");
      const commit = type === "commit" ? bySha.get(sha) : targetType === "commit" ? bySha.get(targetSha) : undefined;
      if (commit && name) (commit.tags ??= []).push(name);
    }
    return commits;
  }

  async diffTags(project: ProjectRow): Promise<GitTagVersion[]> {
    return this.listDiffTags(this.requireRepository(project.id));
  }

  private async listDiffTags(root: string): Promise<GitTagVersion[]> {
    const result = await this.git(root, ["--no-replace-objects", "for-each-ref", "--sort=refname",
      "--format=%(objecttype)%00%(objectname)%00%(*objecttype)%00%(*objectname)%00%(refname:strip=2)%00%(committerdate:iso-strict)%00%(*committerdate:iso-strict)", "refs/tags"]);
    const tags = result.stdout.split(/\r?\n/).flatMap((line) => {
      const [type, sha, targetType, targetSha, name, committedAt, targetCommittedAt] = line.split("\0");
      return type === "commit" && name ? [{ name, sha, committedAt }]
        : type === "tag" && targetType === "commit" && name ? [{ name, sha: targetSha, committedAt: targetCommittedAt }] : [];
    });
    // Use the date of the version rather than the date someone happened to
    // tag it. Git timestamps have one-second resolution; in a tie, descendants
    // precede their ancestors so rapidly successive commits stay in order.
    const seen = new Map<number, string>();
    let tied = false;
    for (const tag of tags) {
      const time = Date.parse(tag.committedAt);
      const sha = seen.get(time);
      if (sha && sha !== tag.sha) { tied = true; break; }
      seen.set(time, tag.sha);
    }
    const order = tied ? (await this.git(root, ["--no-replace-objects", "log", "--tags", "--topo-order", "--simplify-by-decoration", "--format=%H"])).stdout.trim().split(/\r?\n/) : [];
    const rank = new Map(order.map((sha, index) => [sha, index]));
    return tags.sort((a, b) => Date.parse(b.committedAt) - Date.parse(a.committedAt)
      || (rank.get(a.sha) ?? order.length) - (rank.get(b.sha) ?? order.length));
  }

  async materializeDiffTags(project: ProjectRow, tagA: Pick<GitTagVersion, "name" | "sha">, tagB: Pick<GitTagVersion, "name" | "sha">,
    scratch: string, signal: AbortSignal) {
    const root = this.requireRepository(project.id);
    const tags = await this.listDiffTags(root);
    const a = tags.findIndex(({ name, sha }) => name === tagA.name && sha === tagA.sha);
    const b = tags.findIndex(({ name, sha }) => name === tagB.name && sha === tagB.sha);
    if (a < 0 || b < 0) throw httpError(409, "GIT_DIFF_TAG_CHANGED");
    if (tagA.sha === tagB.sha) throw httpError(422, "GIT_DIFF_TAG_PAIR");
    const [newer, older] = a < b ? [tagA, tagB] : [tagB, tagA];
    const deadline = AbortSignal.timeout(this.config.compileTimeoutMs);
    const jobSignal = AbortSignal.any([signal, deadline]);
    try {
      const before = await materializeGitDiffTree(this.config, root, older.sha, path.join(scratch, "old"), project, jobSignal);
      const after = await materializeGitDiffTree(this.config, root, newer.sha, path.join(scratch, "new"), project, jobSignal);
      if (!before.settings.mainFile || !after.settings.mainFile) throw httpError(422, "GIT_DIFF_MAIN_MISSING");
      return [before, after] as const;
    } catch (error) {
      if (deadline.aborted && !signal.aborted) throw httpError(422, "HISTORY_DIFF_TIMEOUT");
      throw error;
    }
  }

  async diff(project: ProjectRow, revision?: string): Promise<ProjectGitDiff> {
    const root = this.requireRepository(project.id);
    let title = "Working tree";
    let output = "";
    let omittedUntrackedFiles = 0;
    if (revision) {
      const sha = validateRevision(revision);
      await this.verifyCommit(root, sha);
      title = sha;
      output = (await this.git(root, ["show", "--no-ext-diff", "--format=fuller", "--unified=3", sha, "--"])).stdout;
    } else {
      const hasHead = (await this.git(root, ["rev-parse", "--verify", "HEAD"], [128])).code === 0;
      // The empty tree is valid even in an unborn repository. Comparing to
      // the working tree (rather than --cached) matches what Commit backs up.
      const base = hasHead ? "HEAD" : (await this.git(root, ["hash-object", "-t", "tree", "--stdin"])).stdout.trim();
      output = (await this.git(root, ["diff", "--no-ext-diff", "--unified=3", base, "--", ...backupPaths])).stdout;
      const untracked = (await this.git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...backupPaths])).stdout
        .split("\0").filter(Boolean);
      let previewed = 0;
      for (const file of untracked.slice(0, MAX_DIFF_UNTRACKED_FILES)) {
        if (Buffer.byteLength(output, "utf8") >= MAX_DIFF_OUTPUT) break;
        const addition = await this.git(root, ["diff", "--no-ext-diff", "--no-index", "--", "/dev/null", file === "-" ? "./-" : file], [1]);
        output += `${output && !output.endsWith("\n") ? "\n" : ""}${addition.stdout}`;
        previewed++;
      }
      omittedUntrackedFiles = untracked.length - previewed;
    }
    const bytes = Buffer.byteLength(output, "utf8");
    return {
      title,
      diff: bytes > MAX_DIFF_OUTPUT ? Buffer.from(output).subarray(0, MAX_DIFF_OUTPUT).toString("utf8") : output,
      truncated: bytes > MAX_DIFF_OUTPUT || omittedUntrackedFiles > 0,
      omittedUntrackedFiles
    };
  }

  async checkout(project: ProjectRow, revisionInput: string | null, force: boolean): Promise<string> {
    const root = this.requireRepository(project.id);
    const settings = this.settings(project.id);
    const branch = await this.currentBranch(root);
    const returning = revisionInput === null;
    const target = returning
      ? branch ?? await this.detachedBackupBranch(root, settings?.default_branch)
      : await this.verifyCommit(root, validateRevision(revisionInput));
    if (target === null) throw httpError(409, "GIT_BACKUP_BRANCH_NOT_FOUND");
    await this.assertRevisionHasNoSymlinks(root, returning ? `refs/heads/${target}` : target);
    const backupBranch = returning ? target : branch;
    if (backupBranch && settings?.default_branch !== backupBranch) {
      // The stored value in older projects came from GitHub, not the local
      // repo. Persist the verified local branch before changing HEAD.
      this.ensureProjectSettings(project.id);
      this.db.prepare("UPDATE project_git_settings SET default_branch = ?, updated_at = ? WHERE project_id = ?")
        .run(backupBranch, new Date().toISOString(), project.id);
    }
    if (force) {
      await this.git(root, ["reset", "--hard", "HEAD"]);
      await this.git(root, ["clean", "-fdx"]);
    }
    await this.git(root, returning
      ? ["-c", "core.hooksPath=/dev/null", "switch", "--no-guess", ...(force ? ["--force"] : []), "--", target]
      : ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", ...(force ? ["--force"] : []), target]);
    assertNoSourceSymlinks(this.config, project.id);
    return target;
  }

  async discardChanges(project: ProjectRow): Promise<void> {
    const root = this.requireRepository(project.id);
    const head = await this.git(root, ["rev-parse", "--verify", "HEAD"], [128]);
    if (head.code !== 0) throw httpError(409, "GIT_NO_COMMIT");
    await this.assertRevisionHasNoSymlinks(root, head.stdout.trim());
    await this.git(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...backupPaths]);
    assertNoSourceSymlinks(this.config, project.id);
  }

  private async currentBranch(root: string): Promise<string | null> {
    const result = await this.git(root, ["symbolic-ref", "--quiet", "HEAD"], [1]);
    const ref = result.stdout.trim();
    return result.code === 0 && ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
  }

  private async detachedBackupBranch(root: string, saved?: string): Promise<string | null> {
    const result = await this.git(root, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"]);
    const branches = result.stdout.trim().split("\n").filter(Boolean);
    if (saved && branches.includes(saved)) return saved;
    // A legacy checkout may already be detached with an incorrect saved
    // branch. Recover if there's exactly one local branch, never guess
    // between branches and never create one from a remote tracking ref.
    return branches.length === 1 ? branches[0] : null;
  }

  private async initializeBranch(root: string, initialBranch: string): Promise<void> {
    const ref = `refs/heads/${initialBranch}`;
    if (initialBranch === "HEAD" || initialBranch.startsWith("-") || (await this.git(root, ["check-ref-format", ref], [1])).code !== 0) {
      throw httpError(400, "GIT_BRANCH_INVALID");
    }
    await this.git(root, ["symbolic-ref", "HEAD", ref]);
  }

  private requireRepository(projectId: string): string {
    const root = sourceRoot(this.config, projectId);
    assertNoSourceSymlinks(this.config, projectId);
    if (!this.gitDirectoryExists(root)) throw httpError(409, "GIT_REPOSITORY_NOT_INITIALIZED");
    return root;
  }

  private gitDirectoryExists(root: string): boolean {
    try {
      if (!fs.lstatSync(path.join(root, ".git")).isDirectory()) throw symbolicLinkError(".git");
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    return true;
  }

  private latestRepositoryAttempt(project: ProjectRow, login: string): RepositoryAttempt | undefined {
    return this.db.prepare(`SELECT * FROM project_git_repository_attempts
      WHERE project_id = ? AND owner_id = ? AND github_login = ? ORDER BY rowid DESC LIMIT 1`)
      .get(project.id, project.owner_id, login) as RepositoryAttempt | undefined;
  }

  private settings(projectId: string): GitSettingsRow | undefined {
    return this.db.prepare("SELECT * FROM project_git_settings WHERE project_id = ?").get(projectId) as GitSettingsRow | undefined;
  }

  private userSettings(userId: string): UserGitHubSettingsRow | undefined {
    return this.db.prepare("SELECT * FROM user_github_settings WHERE user_id = ?").get(userId) as UserGitHubSettingsRow | undefined;
  }

  /** Resolve the effective author identity, applying account defaults. */
  private identityForUser(userId: string): GitIdentity {
    const row = this.db.prepare(`SELECT users.username, settings.git_username, settings.git_email
      FROM users LEFT JOIN user_github_settings settings ON settings.user_id = users.id
      WHERE users.id = ?`).get(userId) as {
      username: string;
      git_username: string | null;
      git_email: string | null;
    } | undefined;
    const username = row?.username ?? "texlite";
    return {
      name: row?.git_username?.trim() || username,
      email: row?.git_email?.trim() || `${username}@texlite.com`
    };
  }

  private requireUserTokenSettings(userId: string): UserGitHubSettingsRow {
    const settings = this.userSettings(userId);
    if (!settings?.token_ciphertext) throw httpError(409, "GIT_TOKEN_NOT_CONFIGURED");
    return settings;
  }

  private ensureProjectSettings(projectId: string): void {
    const timestamp = new Date().toISOString();
    this.db.prepare(`INSERT INTO project_git_settings (project_id, default_branch, created_at, updated_at)
      VALUES (?, 'main', ?, ?) ON CONFLICT(project_id) DO NOTHING`).run(projectId, timestamp, timestamp);
  }

  private async verifyCommit(root: string, revision: string): Promise<string> {
    const result = await this.git(root, ["rev-parse", "--verify", `${revision}^{commit}`], [128]);
    if (result.code !== 0) throw httpError(404, "GIT_REVISION_NOT_FOUND");
    return result.stdout.trim();
  }

  private async assertRevisionHasNoSymlinks(root: string, revision: string): Promise<void> {
    const tree = await this.git(root, ["ls-tree", "-r", "-z", "--full-tree", revision]);
    if (tree.stdout.split("\0").some((entry) => entry.startsWith("120000 "))) {
      throw symbolicLinkError(`Git revision ${revision}`);
    }
  }

  private async githubRequest<T>(token: string, route: string, init: RequestInit, options?: { notFound: T }): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.gitOperationTimeoutMs);
    try {
      const response = await this.githubFetch(`${this.config.githubApiBaseUrl}${route}`, {
        ...init,
        signal: controller.signal,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2026-03-10",
          "User-Agent": "texLite",
          ...(init.body ? { "Content-Type": "application/json" } : {})
        }
      });
      if (options && response.status === 404) return options.notFound;
      if (!response.ok) {
        const authError = classifyGitHubAuthFailure(response.status);
        if (authError) throw httpError(400, authError);
        throw httpError(502, "GIT_OPERATION_FAILED");
      }
      return await response.json() as T;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw httpError(504, "GIT_TIMEOUT");
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private authEnvironment(token: string): NodeJS.ProcessEnv {
    const helper = path.join(this.config.dataDir, "git-askpass.sh");
    if (!fs.existsSync(helper)) {
      fs.writeFileSync(helper, `#!/bin/sh\ncase "$1" in\n  *Username*) printf '%s\\n' 'x-access-token' ;;\n  *) printf '%s\\n' "$TEXLITE_GIT_TOKEN" ;;\nesac\n`, { mode: 0o700 });
    }
    return {
      ...process.env,
      GIT_ASKPASS: helper,
      GIT_TERMINAL_PROMPT: "0",
      TEXLITE_GIT_TOKEN: token
    };
  }

  private ensureGitAvailable(): Promise<void> {
    if (!this.gitAvailability) {
      this.gitAvailability = assertGitAvailable(this.config)
        .then(() => undefined)
        .catch((error) => {
          this.gitAvailability = null;
          throw error;
        });
    }
    return this.gitAvailability;
  }

  private async git(cwd: string, args: string[], allowedCodes: number[] = [], env: NodeJS.ProcessEnv = process.env): Promise<CommandResult> {
    await this.ensureGitAvailable();
    return new Promise((resolve, reject) => {
      // A push can leave SSH, credential helpers and remote helpers behind.
      // Fast local status/history commands avoid the Windows job setup cost.
      const child = args[0] === "push" ? spawnOwnedCommand(this.config.git, ["-c", "credential.helper=", ...args], { cwd, env })
        : spawn(this.config.git, args, { cwd, env, shell: false, windowsHide: true, detached: detachedProcessGroup(), stdio: ["ignore", "pipe", "pipe"] });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let size = 0;
      let timedOut = false;
      let terminated = false;
      const terminate = (): void => {
        if (terminated) return;
        terminated = true;
        void stopProcessTree(child).catch(fail);
      };
      const timer = setTimeout(() => { timedOut = true; terminate(); }, this.config.gitOperationTimeoutMs);
      const collect = (target: Buffer[]) => (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_COMMAND_OUTPUT) terminate();
        else target.push(chunk);
      };
      child.stdout.on("data", collect(stdout));
      child.stderr.on("data", collect(stderr));
      function fail() { clearTimeout(timer); reject(httpError(500, "GIT_OPERATION_FAILED")); }
      child.once("error", fail);
      child.once("close", (code) => {
        clearTimeout(timer);
        afterProcessStop(child, () => {
          const result = { stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), code: code ?? -1 };
          if (timedOut) return reject(httpError(504, "GIT_TIMEOUT"));
          if (size > MAX_COMMAND_OUTPUT) return reject(httpError(413, "GIT_OUTPUT_TOO_LARGE"));
          if (result.code !== 0 && !allowedCodes.includes(result.code)) {
            const pushAuthError = args[0] === "push" ? classifyGitPushFailure(result.stderr) : null;
            return reject(httpError(400, pushAuthError ?? "GIT_COMMAND_FAILED"));
          }
          resolve(result);
        }, fail);
      });
    });
  }

}

export type GitHubAuthenticationError = "GIT_TOKEN_REJECTED";

function classifyGitHubAuthFailure(status: number): GitHubAuthenticationError | null {
  // GitHub's 401/403 responses do not reliably distinguish invalid or expired
  // credentials from insufficient repository access (including SSO/policy
  // restrictions), so give users one actionable message for these cases.
  return status === 401 || status === 403 ? "GIT_TOKEN_REJECTED" : null;
}

export function classifyGitPushFailure(stderr: string): GitHubAuthenticationError | null {
  if (
    /saml|single[- ]sign[- ]on|\bsso\b/i.test(stderr) ||
    /invalid username or token|bad credentials|authentication failed|could not read username/i.test(stderr) ||
    /write access.{0,80}(?:not granted|denied)|permission to .{1,200} denied|repository not found|returned error:\s*403/i.test(stderr)
  ) return "GIT_TOKEN_REJECTED";
  return null;
}

function parseCommit(line: string): GitCommit {
  const [sha = "", shortSha = "", authorName = "", authorEmail = "", authoredAt = "", ...message] = line.split("\x1f");
  return { sha, shortSha, authorName, authorEmail, authoredAt, message: message.join("\x1f") };
}

function validateRevision(value: string): string {
  const revision = value.trim();
  if (!/^[a-f0-9]{7,40}$/i.test(revision)) throw httpError(400, "GIT_REVISION_INVALID");
  return revision;
}

function tokenKey(config: Config): Buffer {
  const target = path.join(config.dataDir, "git-token.key");
  if (!fs.existsSync(target)) {
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(target, randomBytes(32), { flag: "wx", mode: 0o600 }); }
    catch (error) { if (!fs.existsSync(target)) throw error; }
  }
  const key = fs.readFileSync(target);
  if (key.length !== 32) throw httpError(500, "GIT_OPERATION_FAILED");
  return key;
}

function encryptToken(config: Config, token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenKey(config), iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}

function decryptToken(config: Config, encoded: string): string {
  const [version, ivText, tagText, encryptedText] = encoded.split(".");
  if (version !== "v1" || !ivText || !tagText || !encryptedText) throw httpError(500, "GIT_OPERATION_FAILED");
  try {
    const decipher = createDecipheriv("aes-256-gcm", tokenKey(config), Buffer.from(ivText, "base64url"));
    decipher.setAuthTag(Buffer.from(tagText, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(encryptedText, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw httpError(500, "GIT_OPERATION_FAILED");
  }
}
