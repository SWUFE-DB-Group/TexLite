/** Project Git payloads, shared by the server and the browser. */

export const MAX_GIT_TAG_BYTES = 128;

export interface GitIdentity {
  name: string;
  email: string;
}

export interface GitCommit {
  sha: string;
  shortSha: string;
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  message: string;
  tags?: string[];
}

export interface GitCommitResult {
  commit: GitCommit;
  /** The commit succeeded, but Git declined to create the requested tag. */
  tagFailed?: string;
}

export interface GitTagVersion {
  name: string;
  /** The commit this tag names, not the annotated tag object. */
  sha: string;
  committedAt: string;
}

export function hasComparableGitTags(tags: readonly GitTagVersion[]): boolean {
  return tags.some(({ sha }) => sha !== tags[0]?.sha);
}

export interface PendingGitRepository {
  name: string;
  isPrivate: boolean;
}

export interface ProjectGitStatus {
  initialized: boolean;
  tokenConfigured: boolean;
  githubLogin: string | null;
  remoteUrl: string | null;
  repositoryName: string | null;
  repositoryHtmlUrl: string | null;
  pendingRepository: PendingGitRepository | null;
  /** Local backup branch to return to; null when no safe target is known. */
  defaultBranch: string | null;
  branch: string | null;
  dirty: boolean;
  restorable: boolean;
  changedFiles: number;
  ahead: number;
  latestCommit: GitCommit | null;
  /** The project owner's configured author identity for new commits. */
  commitIdentity: GitIdentity;
}

export interface ProjectGitDiff {
  title: string;
  diff: string;
  truncated: boolean;
  omittedUntrackedFiles: number;
}
