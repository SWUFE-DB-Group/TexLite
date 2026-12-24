import fs from "node:fs";
import Database from "better-sqlite3";
import type { Config } from "./config.js";
import { commentMentionNames } from "../shared/commentMentionTokens.js";
import { foldUsername } from "../shared/usernames.js";
import { parseManifest, sameRecoveryState, type HistoryManifest } from "./historyManifest.js";
import type { ProjectIconColor } from "../shared/projectIcons.js";

export type DatabaseConnection = Database.Database;

export type UserRole = "admin" | "user";

export interface UserRow {
  id: string;
  username: string;
  display_name: string;
  avatar_style?: string | null;
  avatar_svg?: string | null;
  password_hash: string;
  role: UserRole;
  disabled: number;
  must_change_password: number;
  can_create_projects: number;
  show_project_counts?: number;
  created_at: string;
}

export interface ProjectRow {
  id: string;
  owner_id: string;
  last_modified_by: string | null;
  name: string;
  main_file: string;
  latexmkrc: string | null;
  engine: "pdflatex" | "xelatex" | "lualatex";
  icon: string | null;
  icon_color: ProjectIconColor;
  chktex_enabled: number;
  tex_fmt_config: string;
  created_at: string;
  updated_at: string;
}

interface DatabaseMigrationContext {
  /**
   * Before migrations were tracked, `project_tags` was copied into
   * `user_tags` on every startup.  Only databases from before private tags
   * existed need that one-time conversion.  An existing `user_tags` table is
   * evidence that a prior TexLite release has already performed it; importing
   * again could recreate a tag that its owner deliberately deleted.
   */
  migrateLegacyProjectTags: boolean;
  /** These backfills are safe only while introducing their missing column. */
  backfillAdminCanCreateProjects: boolean;
  backfillProjectLastModifiedBy: boolean;
  backfillCompileRunMainFile: boolean;
  backfillEditSegmentBytes: boolean;
}

interface DatabaseMigration {
  version: number;
  name: string;
  apply: (db: DatabaseConnection, context: DatabaseMigrationContext) => void;
}

const migrationsTable = "texlite_schema_migrations";

/**
 * Keep this list append-only. Existing migration bodies must never be changed
 * after release: a database records the version only after that migration's
 * transaction has committed.
 *
 * Version 1 deliberately folds the untracked historical schema setup into a
 * single baseline. It upgrades every database released before versioned
 * migrations while preserving the current schema for new installations.
 */
const databaseMigrations: readonly DatabaseMigration[] = [
  // Append future migrations below this entry. Never insert before or modify
  // the released baseline: recorded databases will intentionally skip it.
  { version: 1, name: "baseline_schema_and_legacy_upgrade", apply: applyBaselineMigration },
  { version: 2, name: "add_project_chktex_enabled", apply: (db) => {
    if (!missingColumn(db, "projects", "chktex_enabled")) return;
    db.exec("ALTER TABLE projects ADD COLUMN chktex_enabled INTEGER NOT NULL DEFAULT 0 CHECK (chktex_enabled IN (0, 1))");
  } },
  { version: 3, name: "move_github_tokens_to_user_accounts", apply: migrateGitHubTokensToUsers },
  { version: 4, name: "add_comment_resolution_metadata", apply: (db) => {
    if (missingColumn(db, "comments", "resolved_by")) {
      db.exec("ALTER TABLE comments ADD COLUMN resolved_by TEXT REFERENCES users(id) ON DELETE SET NULL");
    }
    if (missingColumn(db, "comments", "resolved_at")) {
      db.exec("ALTER TABLE comments ADD COLUMN resolved_at TEXT");
    }
  } },
  { version: 5, name: "add_update_notifications", apply: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS update_check_cache (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        latest_version TEXT,
        next_check_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dismissed_updates (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        version TEXT NOT NULL
      );
    `);
  } },
  { version: 6, name: "add_user_avatar_style", apply: (db) => {
    if (missingColumn(db, "users", "avatar_style")) db.exec("ALTER TABLE users ADD COLUMN avatar_style TEXT");
  } },
  { version: 7, name: "add_user_avatar_svg", apply: (db) => {
    if (missingColumn(db, "users", "avatar_svg")) db.exec("ALTER TABLE users ADD COLUMN avatar_svg TEXT");
  } },
  { version: 8, name: "use_username_avatar_seed", apply: (db) => {
    // Retain style choices; the first image request stores a username-seeded SVG.
    db.exec("UPDATE users SET avatar_svg = NULL WHERE avatar_svg IS NOT NULL");
  } },
  { version: 9, name: "add_snapshot_file_tracking", apply: (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS project_history_files (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      included INTEGER NOT NULL CHECK (included IN (0, 1)),
      PRIMARY KEY (project_id, path)
    )`);
  } },
  { version: 10, name: "add_external_agent_tasks", apply: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_policy (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        allowed TEXT NOT NULL DEFAULT '[]'
      );
      INSERT OR IGNORE INTO agent_policy (id) VALUES (1);
      -- Keep ownership labels and cleanup locators after a project/user is deleted.
      -- External processes and native conversations cannot be removed by FK cascades.
      CREATE TABLE IF NOT EXISTS agent_tasks (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, user_id TEXT NOT NULL,
        project_name TEXT NOT NULL, user_name TEXT NOT NULL, agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'ready', cleanup_state TEXT NOT NULL DEFAULT 'none',
        error_code TEXT, native_session_id TEXT, ever_started INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, started_at TEXT, ended_at TEXT,
        exit_code INTEGER
      );
      CREATE INDEX IF NOT EXISTS agent_tasks_project_user ON agent_tasks(project_id, user_id, updated_at);
      CREATE INDEX IF NOT EXISTS agent_tasks_user ON agent_tasks(user_id, updated_at);
      CREATE INDEX IF NOT EXISTS agent_tasks_state ON agent_tasks(state, updated_at);
      CREATE TABLE IF NOT EXISTS agent_cleanup_events (
        id INTEGER PRIMARY KEY, task_id TEXT NOT NULL, actor_id TEXT,
        project_id TEXT NOT NULL, agent_id TEXT NOT NULL,
        action TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
  } },
  { version: 11, name: "track_agent_native_cleanup_completion", apply: (db) => {
    if (missingColumn(db, "agent_tasks", "native_cleanup_done")) {
      db.exec("ALTER TABLE agent_tasks ADD COLUMN native_cleanup_done INTEGER NOT NULL DEFAULT 0 CHECK (native_cleanup_done IN (0, 1))");
    }
  } },
  { version: 12, name: "add_comment_suggestions", apply: (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS comment_suggestions (
      comment_id TEXT PRIMARY KEY REFERENCES comments(id) ON DELETE CASCADE,
      original_text TEXT NOT NULL,
      replacement_text TEXT NOT NULL,
      reviewer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
      decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      decided_at TEXT,
      apply_update BLOB,
      apply_range TEXT
    );
    `);
    if (missingColumn(db, "comment_mentions", "kind")) db.exec("ALTER TABLE comment_mentions ADD COLUMN kind TEXT NOT NULL DEFAULT 'mention' CHECK (kind IN ('mention', 'review'))");
  } },
  { version: 13, name: "move_reviewer_to_comments", apply: (db) => {
    if (missingColumn(db, "comments", "reviewer_id")) db.exec("ALTER TABLE comments ADD COLUMN reviewer_id TEXT REFERENCES users(id) ON DELETE SET NULL");
    if (!missingColumn(db, "comment_suggestions", "reviewer_id")) {
      db.exec(`UPDATE comments SET reviewer_id = (
        SELECT reviewer_id FROM comment_suggestions WHERE comment_id = comments.id
      ) WHERE id IN (SELECT comment_id FROM comment_suggestions);
      ALTER TABLE comment_suggestions DROP COLUMN reviewer_id;`);
    }
  } },
  { version: 14, name: "keep_reviewers_on_suggestions", apply: (db) => {
    if (missingColumn(db, "comment_suggestions", "reviewer_id")) db.exec("ALTER TABLE comment_suggestions ADD COLUMN reviewer_id TEXT REFERENCES users(id) ON DELETE SET NULL");
    if (!missingColumn(db, "comments", "reviewer_id")) {
      db.exec(`UPDATE comment_suggestions SET reviewer_id = (
        SELECT reviewer_id FROM comments WHERE id = comment_suggestions.comment_id
      );
      DELETE FROM comment_mentions WHERE kind = 'review' AND comment_id NOT IN (SELECT comment_id FROM comment_suggestions);
      ALTER TABLE comments DROP COLUMN reviewer_id;`);
    }
  } },
  { version: 15, name: "add_project_view_links", apply: (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS project_view_links (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS project_view_links_project ON project_view_links(project_id, created_at DESC);`);
  } },
  { version: 16, name: "remove_revoked_project_view_links", apply: (db) => {
    if (missingColumn(db, "project_view_links", "revoked_at")) return;
    db.exec(`DELETE FROM project_view_links WHERE revoked_at IS NOT NULL;
      ALTER TABLE project_view_links DROP COLUMN revoked_at;`);
  } },
  { version: 17, name: "store_encrypted_view_link_tokens", apply: (db) => {
    if (missingColumn(db, "project_view_links", "token_ciphertext")) {
      db.exec("ALTER TABLE project_view_links ADD COLUMN token_ciphertext TEXT");
    }
  } },
  { version: 18, name: "add_citation_collections", apply: (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS citation_library_collections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      created_at TEXT NOT NULL,
      UNIQUE (user_id, name)
    );
    CREATE TABLE IF NOT EXISTS citation_library_entry_collections (
      entry_id TEXT NOT NULL REFERENCES citation_library_entries(id) ON DELETE CASCADE,
      collection_id TEXT NOT NULL REFERENCES citation_library_collections(id) ON DELETE CASCADE,
      PRIMARY KEY (entry_id, collection_id)
    );
    CREATE INDEX IF NOT EXISTS citation_library_entry_collections_collection
      ON citation_library_entry_collections(collection_id, entry_id);`);
  } },
  { version: 19, name: "add_citation_notes", apply: (db) => {
    if (missingColumn(db, "citation_library_entries", "notes")) {
      db.exec("ALTER TABLE citation_library_entries ADD COLUMN notes TEXT NOT NULL DEFAULT ''");
    }
  } },
  { version: 20, name: "add_user_git_identity", apply: (db) => {
    if (missingColumn(db, "user_github_settings", "git_username")) {
      db.exec("ALTER TABLE user_github_settings ADD COLUMN git_username TEXT");
    }
    if (missingColumn(db, "user_github_settings", "git_email")) {
      db.exec("ALTER TABLE user_github_settings ADD COLUMN git_email TEXT");
    }
  } },
  { version: 21, name: "add_citation_venue", apply: (db) => {
    if (missingColumn(db, "citation_library_entries", "venue")) {
      db.exec("ALTER TABLE citation_library_entries ADD COLUMN venue TEXT");
    }
  } },
  // A coding agent took part in a snapshot or an edit segment. Rows written
  // before this migration cannot be classified reliably and stay false.
  { version: 22, name: "add_agent_history_flags", apply: (db) => {
    if (missingColumn(db, "project_history_versions", "has_agent")) {
      db.exec("ALTER TABLE project_history_versions ADD COLUMN has_agent INTEGER NOT NULL DEFAULT 0");
    }
    if (missingColumn(db, "project_edit_segments", "has_agent")) {
      db.exec("ALTER TABLE project_edit_segments ADD COLUMN has_agent INTEGER NOT NULL DEFAULT 0");
    }
  } },
  // Which stored file contents each snapshot uses, and how many snapshots use
  // each content. Retention and storage statistics read these instead of
  // parsing every manifest. Triggers keep both in step with the manifests;
  // deleting a snapshot cascades and releases its references.
  { version: 23, name: "add_history_version_objects", apply: createHistoryObjectIndex },
  // Edit-history retention removes the oldest records first. This order lets
  // it read just those rows instead of sorting the project's whole history.
  { version: 24, name: "add_edit_segment_age_index", apply: (db) => {
    db.exec(`CREATE INDEX IF NOT EXISTS project_edit_segments_project_updated
      ON project_edit_segments(project_id, updated_at)`);
  } },
  // Development databases may have applied an unreleased draft of migration
  // 23 that had only the per-snapshot rows. Complete the index and rebuild the
  // reference counts from those rows; on any other database this is a no-op
  // apart from recounting.
  { version: 25, name: "complete_history_object_index", apply: (db) => {
    createHistoryObjectIndex(db);
    db.exec(`DROP INDEX IF EXISTS project_history_version_objects_digest;
      DELETE FROM project_history_objects;
      INSERT INTO project_history_objects (project_id, digest, size, refs)
        SELECT project_id, digest, MAX(size), COUNT(*) FROM project_history_version_objects GROUP BY project_id, digest;`);
  } },
  { version: 26, name: "add_pending_project_deletions", apply: (db) => {
    // These records must outlive the projects they refer to.
    db.exec("CREATE TABLE IF NOT EXISTS pending_project_deletions (project_id TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID");
  } },
  { version: 27, name: "add_project_tex_fmt_config", apply: (db) => {
    if (!missingColumn(db, "projects", "tex_fmt_config")) return;
    db.exec("ALTER TABLE projects ADD COLUMN tex_fmt_config TEXT NOT NULL DEFAULT 'wrap = false'");
  } },
  { version: 28, name: "track_agent_native_session_storage", apply: (db) => {
    if (missingColumn(db, "agent_tasks", "native_session_storage")) {
      db.exec("ALTER TABLE agent_tasks ADD COLUMN native_session_storage TEXT CHECK (native_session_storage IN ('private', 'shared'))");
    }
  } },
  { version: 29, name: "track_agent_recovery_snapshot", apply: (db) => {
    if (!missingColumn(db, "agent_tasks", "recovery_snapshot_pending")) return;
    db.exec("ALTER TABLE agent_tasks ADD COLUMN recovery_snapshot_pending INTEGER NOT NULL DEFAULT 0 CHECK (recovery_snapshot_pending IN (0, 1))");
  } },
  { version: 30, name: "track_github_repository_creation", apply: (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS project_git_repository_attempts (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      github_login TEXT NOT NULL COLLATE NOCASE,
      repository_name TEXT NOT NULL COLLATE NOCASE,
      attempt_id TEXT NOT NULL,
      private INTEGER NOT NULL CHECK (private IN (0, 1)),
      align_unborn INTEGER NOT NULL CHECK (align_unborn IN (0, 1)),
      PRIMARY KEY (project_id, owner_id, github_login, repository_name)
    )`);
  } },
  { version: 31, name: "add_user_project_count_preference", apply: (db) => {
    if (missingColumn(db, "users", "show_project_counts")) {
      db.exec("ALTER TABLE users ADD COLUMN show_project_counts INTEGER NOT NULL DEFAULT 1 CHECK (show_project_counts IN (0, 1))");
    }
  } },
  { version: 32, name: "retire_agent_review_for_removed_source", apply: (db) => {
    if (missingColumn(db, "project_edit_segments", "agent_review_retired")) {
      db.exec("ALTER TABLE project_edit_segments ADD COLUMN agent_review_retired INTEGER NOT NULL DEFAULT 0");
    }
  } },
  { version: 33, name: "remember_comment_reply_submissions", apply: (db) => {
    // Keep the receipt if the reply itself is deleted, so a delayed retry
    // cannot recreate it. Deleting the parent thread removes both.
    db.exec(`CREATE TABLE IF NOT EXISTS comment_reply_submissions (
      comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
      author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      submission_id TEXT NOT NULL,
      reply_id TEXT NOT NULL,
      PRIMARY KEY (comment_id, author_id, submission_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS comment_reply_submissions_author ON comment_reply_submissions(author_id);`);
  } },
  { version: 34, name: "remove_stale_unread_comment_mentions", apply: removeStaleUnreadCommentMentions },
  { version: 35, name: "remove_redundant_history_snapshots", apply: removeRedundantHistorySnapshots },
  { version: 36, name: "add_project_icon_color", apply: (db) => {
    if (!missingColumn(db, "projects", "icon_color")) return;
    db.exec(`ALTER TABLE projects ADD COLUMN icon_color TEXT NOT NULL DEFAULT 'green'
      CHECK (icon_color IN ('green', 'teal', 'blue', 'indigo', 'purple', 'rose', 'amber', 'slate')
        OR (length(icon_color) = 7 AND substr(icon_color, 1, 1) = '#' AND substr(icon_color, 2) NOT GLOB '*[^0-9a-f]*'))`);
  } },
  { version: 37, name: "track_comment_anchor_coordinates", apply: (db) => {
    if (!missingColumn(db, "comments", "anchor_normalized")) return;
    // Existing installations can contain both disk and editor offsets. Verify
    // them lazily against the source under its normal project operation.
    db.exec(`ALTER TABLE comments ADD COLUMN anchor_normalized INTEGER NOT NULL DEFAULT 1 CHECK (anchor_normalized IN (0, 1));
      UPDATE comments SET anchor_normalized = 0;
      UPDATE comment_suggestions SET original_text = replace(replace(original_text, char(13,10), char(10)), char(13), char(10))
        WHERE instr(original_text, char(13)) > 0;`);
  } },
  { version: 38, name: "add_project_favorites", apply: (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS project_favorites (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, project_id)
    );
    CREATE INDEX IF NOT EXISTS project_favorites_project_id ON project_favorites(project_id);`);
  } },
  { version: 39, name: "track_collaboration_disk_overrides", apply: (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS collaboration_disk_overrides (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      is_prefix INTEGER NOT NULL DEFAULT 0 CHECK (is_prefix IN (0, 1)),
      PRIMARY KEY (project_id, file_path, is_prefix)
    ) WITHOUT ROWID`);
  } },
  { version: 40, name: "journal_collaboration_moves", apply: (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS collaboration_pending_moves (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      move_update BLOB NOT NULL
    ) WITHOUT ROWID`);
  } },
  { version: 41, name: "embedded_mcp_access", apply: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS mcp_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
      );
      CREATE TABLE IF NOT EXISTS mcp_tokens (
        id TEXT PRIMARY KEY,
        digest TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        writable INTEGER NOT NULL CHECK (writable IN (0, 1)),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS mcp_tokens_user ON mcp_tokens(user_id, created_at);
      CREATE INDEX IF NOT EXISTS mcp_tokens_project ON mcp_tokens(project_id);
      CREATE TABLE IF NOT EXISTS mcp_write_receipts (
        token_id TEXT NOT NULL REFERENCES mcp_tokens(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        result_json TEXT,
        PRIMARY KEY (token_id, key)
      ) WITHOUT ROWID
    `);
  } },
  { version: 42, name: "mcp_account_scope_and_expiry", apply: (db) => {
    // An unversioned database may already have the current table shape.
    if (!(db.pragma("table_info('mcp_tokens')") as { name: string }[]).some(column => column.name === "writable")) return;
    db.exec(`
      ALTER TABLE mcp_write_receipts RENAME TO mcp_write_receipts_legacy;
      ALTER TABLE mcp_tokens RENAME TO mcp_tokens_legacy;
      CREATE TABLE mcp_tokens (
        id TEXT PRIMARY KEY,
        digest TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT
      );
      INSERT INTO mcp_tokens (id, digest, user_id, project_id, name, created_at, expires_at, revoked_at)
      SELECT id, digest, user_id, project_id, name, created_at, expires_at,
        CASE WHEN writable = 0 THEN COALESCE(revoked_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) ELSE revoked_at END
      FROM mcp_tokens_legacy;
      CREATE TABLE mcp_write_receipts (
        token_id TEXT NOT NULL REFERENCES mcp_tokens(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        result_json TEXT,
        PRIMARY KEY (token_id, key)
      ) WITHOUT ROWID;
      INSERT INTO mcp_write_receipts SELECT r.*
        FROM mcp_write_receipts_legacy r JOIN mcp_tokens t ON t.id = r.token_id
        WHERE t.revoked_at IS NULL;
      DROP TABLE mcp_write_receipts_legacy;
      DROP TABLE mcp_tokens_legacy;
      CREATE INDEX mcp_tokens_user ON mcp_tokens(user_id, created_at);
      CREATE INDEX mcp_tokens_project ON mcp_tokens(project_id);
    `);
  } },
  // A development build already recorded this migration. Keep its exact
  // identity for those databases, but don't create or remove the unused
  // column now that Agent model tracking has been dropped.
  { version: 43, name: "add_comment_agent_origin", apply: () => {} },
  { version: 44, name: "feishu_comment_notifications", apply: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS feishu_notification_settings (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        connection TEXT NOT NULL,
        preferences TEXT NOT NULL,
        locale TEXT NOT NULL,
        signs_requests INTEGER NOT NULL DEFAULT 0,
        last_sent_at TEXT,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS feishu_notification_jobs (
        user_id TEXT NOT NULL REFERENCES feishu_notification_settings(user_id) ON DELETE CASCADE,
        event_key TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
        reply_id TEXT REFERENCES comment_replies(id) ON DELETE CASCADE,
        mention_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment', 'reply')),
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, event_key)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS feishu_notification_jobs_due ON feishu_notification_jobs(next_attempt_at);
    `);
  } },
  { version: 45, name: "add_discord_comment_notifications", apply: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS notification_settings (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        channel TEXT NOT NULL CHECK (channel IN ('discord', 'feishu')),
        connection TEXT NOT NULL,
        preferences TEXT NOT NULL,
        signs_requests INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, channel)
      ) WITHOUT ROWID;
    `);
    const targetColumns = ["user_id", "channel", "connection", "preferences", "signs_requests"];
    const selectColumns = ["user_id", "'feishu'", "connection", "preferences", "signs_requests"];
    if (!missingColumn(db, "notification_settings", "locale")) {
      targetColumns.push("locale");
      selectColumns.push(missingColumn(db, "feishu_notification_settings", "locale") ? "'en'" : "locale");
    }
    if (!missingColumn(db, "notification_settings", "last_sent_at")) {
      targetColumns.push("last_sent_at");
      selectColumns.push(missingColumn(db, "feishu_notification_settings", "last_sent_at") ? "NULL" : "last_sent_at");
    }
    if (!missingColumn(db, "notification_settings", "last_error")) {
      targetColumns.push("last_error");
      selectColumns.push(missingColumn(db, "feishu_notification_settings", "last_error") ? "NULL" : "last_error");
    }
    db.exec(`
      INSERT OR IGNORE INTO notification_settings (${targetColumns.join(", ")})
        SELECT ${selectColumns.join(", ")} FROM feishu_notification_settings;
      DROP TABLE IF EXISTS feishu_notification_jobs;
      DROP TABLE IF EXISTS feishu_notification_settings;
    `);
  } },
  { version: 46, name: "add_notification_share_details", apply: (db) => {
    if (!missingColumn(db, "notification_settings", "share_details")) return;
    db.exec("ALTER TABLE notification_settings ADD COLUMN share_details INTEGER NOT NULL DEFAULT 0 CHECK (share_details IN (0, 1))");
  } },
  { version: 47, name: "drop_notification_locale", apply: (db) => {
    if (missingColumn(db, "notification_settings", "locale")) return;
    db.exec("ALTER TABLE notification_settings DROP COLUMN locale");
  } },
  { version: 48, name: "drop_notification_delivery_records", apply: (db) => {
    db.exec("DROP TABLE IF EXISTS notification_jobs;");
    if (!missingColumn(db, "notification_settings", "last_sent_at")) {
      db.exec("ALTER TABLE notification_settings DROP COLUMN last_sent_at");
    }
    if (!missingColumn(db, "notification_settings", "last_error")) {
      db.exec("ALTER TABLE notification_settings DROP COLUMN last_error");
    }
  } }
];

/** Repair duplicate recovery points written before net autosave changes were tracked. */
function removeRedundantHistorySnapshots(db: DatabaseConnection): void {
  interface Row { id: string; rowid: number; created_at: string; reason: string; label: string | null; manifest_json: string; path_count: number | null }
  const projects = db.prepare<[], { id: string }>("SELECT id FROM projects").all();
  const read = db.prepare<[string, string, number], Row>(`SELECT id, rowid, created_at, reason, label, manifest_json,
    CASE WHEN json_valid(changed_paths_json) THEN json_array_length(changed_paths_json) END AS path_count
    FROM project_history_versions WHERE project_id = ? AND (created_at, rowid) > (?, ?)
    ORDER BY created_at, rowid LIMIT 64`);
  const remove = db.prepare("DELETE FROM project_history_versions WHERE id = ? AND project_id = ?");
  const clearPaths = db.prepare("UPDATE project_history_versions SET changed_paths_json = '[]' WHERE id = ? AND project_id = ?");
  for (const { id } of projects) {
    let previous: HistoryManifest | null = null;
    let createdAt = "";
    let rowId = 0;
    for (;;) {
      const rows = read.all(id, createdAt, rowId);
      if (!rows.length) break;
      for (const row of rows) {
        // Do not infer anything from damaged metadata, or delete across it.
        let manifest: HistoryManifest;
        try { manifest = parseManifest(row.manifest_json); }
        catch { previous = null; continue; }
        if (row.path_count === null) { previous = null; continue; }
        if (previous && sameRecoveryState(previous, manifest) && row.reason !== "initial") {
          if (!row.label) { remove.run(row.id, id); continue; }
          if (row.path_count > 0) clearPaths.run(row.id, id);
        }
        if (row.path_count > 0 || row.label || row.reason === "checkpoint") previous = manifest;
      }
      ({ created_at: createdAt, rowid: rowId } = rows.at(-1)!);
    }
  }
}

/** Reconcile old ordinary unread notifications without reissuing or touching review requests. */
function removeStaleUnreadCommentMentions(db: DatabaseConnection): void {
  interface Row { cursor: number; id: string; username: string; content: string }
  const read = db.prepare<[number], Row>(`SELECT m.rowid AS cursor, m.id, u.username,
    CASE WHEN m.reply_id IS NULL THEN c.content ELSE COALESCE(r.content, '') END AS content
    FROM comment_mentions m JOIN users u ON u.id = m.mentioned_user_id
    JOIN comments c ON c.id = m.comment_id LEFT JOIN comment_replies r ON r.id = m.reply_id
    WHERE m.rowid > ? AND m.kind = 'mention' AND m.read_at IS NULL ORDER BY m.rowid LIMIT 256`);
  const remove = db.prepare("DELETE FROM comment_mentions WHERE id = ?");
  let cursor = 0;
  for (;;) {
    const batch = read.all(cursor);
    if (!batch.length) return;
    for (const notice of batch) {
      if (!commentMentionNames(notice.content).has(foldUsername(notice.username))) remove.run(notice.id);
    }
    cursor = batch.at(-1)!.cursor;
  }
}

/** Create the snapshot object index and its triggers, and index existing snapshots. */
function createHistoryObjectIndex(db: DatabaseConnection): void {
  const insertObjects = (version: string) => `INSERT OR IGNORE INTO project_history_version_objects (version_id, project_id, digest, size)
    SELECT ${version}.id, ${version}.project_id, json_extract(file.value, '$.digest'), json_extract(file.value, '$.size')
    FROM json_each(${version}.manifest_json, '$.files') AS file`;
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_history_version_objects (
      version_id TEXT NOT NULL REFERENCES project_history_versions(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      size INTEGER NOT NULL,
      PRIMARY KEY (version_id, digest)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS project_history_objects (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      digest TEXT NOT NULL,
      size INTEGER NOT NULL,
      refs INTEGER NOT NULL,
      PRIMARY KEY (project_id, digest)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS project_history_version_objects_insert
      AFTER INSERT ON project_history_version_objects BEGIN
        INSERT INTO project_history_objects (project_id, digest, size, refs) VALUES (NEW.project_id, NEW.digest, NEW.size, 1)
          ON CONFLICT(project_id, digest) DO UPDATE SET refs = refs + 1;
      END;
    CREATE TRIGGER IF NOT EXISTS project_history_version_objects_delete
      AFTER DELETE ON project_history_version_objects BEGIN
        UPDATE project_history_objects SET refs = refs - 1 WHERE project_id = OLD.project_id AND digest = OLD.digest;
        DELETE FROM project_history_objects WHERE project_id = OLD.project_id AND digest = OLD.digest AND refs <= 0;
      END;
    CREATE TRIGGER IF NOT EXISTS project_history_versions_objects_insert
      AFTER INSERT ON project_history_versions BEGIN
        ${insertObjects("NEW")};
      END;
    CREATE TRIGGER IF NOT EXISTS project_history_versions_objects_update
      AFTER UPDATE OF manifest_json ON project_history_versions BEGIN
        DELETE FROM project_history_version_objects WHERE version_id = OLD.id;
        ${insertObjects("NEW")};
      END;
    ${insertObjects("history").replace("FROM json_each(history.manifest_json", "FROM project_history_versions AS history, json_each(history.manifest_json")};
  `);
}

function migrateGitHubTokensToUsers(db: DatabaseConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_github_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      token_ciphertext TEXT,
      github_login TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    WITH ranked_tokens AS (
      SELECT project.owner_id AS user_id, settings.token_ciphertext, settings.github_login,
        settings.created_at, settings.updated_at,
        ROW_NUMBER() OVER (
          PARTITION BY project.owner_id
          ORDER BY settings.updated_at DESC, settings.project_id ASC
        ) AS token_rank
      FROM project_git_settings settings
      JOIN projects project ON project.id = settings.project_id
      WHERE settings.token_ciphertext IS NOT NULL
    )
    INSERT OR IGNORE INTO user_github_settings (user_id, token_ciphertext, github_login, created_at, updated_at)
    SELECT user_id, token_ciphertext, github_login, created_at, updated_at
    FROM ranked_tokens WHERE token_rank = 1;

    UPDATE project_git_settings SET token_ciphertext = NULL, github_login = NULL;
  `);
}

export function openDatabase(config: Config): DatabaseConnection {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(config.projectsDir, { recursive: true, mode: 0o700 });
  const db = new Database(config.databasePath, { timeout: 5000 });
  // WAL allows readers to proceed while writes are committed. NORMAL avoids a
  // per-transaction WAL fsync: a sudden host failure can lose the most recent
  // acknowledged transaction, but the database remains consistent.
  db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
  try {
    migrate(db);
  } catch (error) {
    // A failed migration must not leave an open SQLite handle holding a lock
    // while startup unwinds. Its transaction has already been rolled back.
    db.close();
    throw error;
  }
  return db;
}

function migrate(db: DatabaseConnection): void {
  const context: DatabaseMigrationContext = {
    migrateLegacyProjectTags: tableExists(db, "project_tags") && !tableExists(db, "user_tags"),
    backfillAdminCanCreateProjects: missingColumn(db, "users", "can_create_projects"),
    backfillProjectLastModifiedBy: missingColumn(db, "projects", "last_modified_by"),
    backfillCompileRunMainFile: missingColumn(db, "compile_runs", "main_file"),
    backfillEditSegmentBytes: missingColumn(db, "project_edit_segments", "steps_bytes")
  };
  db.exec(`CREATE TABLE IF NOT EXISTS ${migrationsTable} (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const applied = (db.prepare(`SELECT version, name FROM ${migrationsTable}`).all() as Array<{ version: number; name: string }>)
    .map((migration) => ({ version: Number(migration.version), name: migration.name }));
  const knownMigrations = new Map(databaseMigrations.map((migration) => [migration.version, migration]));
  const unknownMigration = applied.find((migration) => !knownMigrations.has(migration.version));
  if (unknownMigration !== undefined) {
    const latestVersion = databaseMigrations.at(-1)?.version ?? 0;
    const direction = unknownMigration.version > latestVersion ? "newer than" : "not recognized by";
    throw new Error(`Database schema version ${unknownMigration.version} is ${direction} this TexLite release.`);
  }
  const renamedMigration = applied.find((migration) => knownMigrations.get(migration.version)?.name !== migration.name);
  if (renamedMigration) {
    throw new Error(`Database migration ${renamedMigration.version} does not match this TexLite release.`);
  }
  const appliedVersions = new Set(applied.map((migration) => migration.version));
  const missingBeforeApplied = databaseMigrations.find((migration) => !appliedVersions.has(migration.version)
    && applied.some((appliedMigration) => appliedMigration.version > migration.version));
  if (missingBeforeApplied) {
    throw new Error(`Database migration ${missingBeforeApplied.version} is missing before a later migration.`);
  }

  const record = db.prepare(`INSERT INTO ${migrationsTable} (version, name, applied_at) VALUES (?, ?, ?)`);
  for (const migration of databaseMigrations) {
    if (appliedVersions.has(migration.version)) continue;
    db.transaction(() => {
      migration.apply(db, context);
      record.run(migration.version, migration.name, new Date().toISOString());
    })();
  }
}

function tableExists(db: DatabaseConnection, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

function missingColumn(db: DatabaseConnection, table: string, column: string): boolean {
  return tableExists(db, table)
    && !db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);
}

function applyBaselineMigration(db: DatabaseConnection, context: DatabaseMigrationContext): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
      disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
      must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
      can_create_projects INTEGER NOT NULL DEFAULT 0 CHECK (can_create_projects IN (0, 1)),
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user_id ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS sessions_expires_at ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      last_modified_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      main_file TEXT NOT NULL DEFAULT 'main.tex',
      latexmkrc TEXT,
      engine TEXT NOT NULL DEFAULT 'xelatex' CHECK (engine IN ('pdflatex', 'xelatex', 'lualatex')),
      icon TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS projects_owner_id ON projects(owner_id);

    CREATE TABLE IF NOT EXISTS project_tags (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      color TEXT NOT NULL CHECK (color IN ('red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray')),
      created_at TEXT NOT NULL,
      UNIQUE (project_id, name)
    );
    CREATE INDEX IF NOT EXISTS project_tags_project_id ON project_tags(project_id);

    CREATE TABLE IF NOT EXISTS tags (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      color TEXT NOT NULL CHECK (color IN ('red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray')),
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_tag_links (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, tag_id)
    );
    CREATE INDEX IF NOT EXISTS project_tag_links_tag_id ON project_tag_links(tag_id);

    CREATE TABLE IF NOT EXISTS user_tags (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      color TEXT NOT NULL CHECK (color IN ('red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (user_id, name)
    );
    CREATE INDEX IF NOT EXISTS user_tags_user_id ON user_tags(user_id);

    CREATE TABLE IF NOT EXISTS user_project_tag_links (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      tag_id TEXT NOT NULL REFERENCES user_tags(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, tag_id)
    );
    CREATE INDEX IF NOT EXISTS user_project_tag_links_tag_id ON user_project_tag_links(tag_id);

    CREATE TABLE IF NOT EXISTS user_project_archives (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      archived_at TEXT NOT NULL,
      PRIMARY KEY (user_id, project_id)
    );
    CREATE INDEX IF NOT EXISTS user_project_archives_project_id ON user_project_archives(project_id);

    CREATE TABLE IF NOT EXISTS project_members (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      permission TEXT NOT NULL CHECK (permission IN ('read', 'edit')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      selected_text TEXT NOT NULL DEFAULT '',
      start_offset INTEGER NOT NULL DEFAULT 0,
      end_offset INTEGER NOT NULL DEFAULT 0,
      context_before TEXT NOT NULL DEFAULT '',
      context_after TEXT NOT NULL DEFAULT '',
      orphaned INTEGER NOT NULL DEFAULT 0 CHECK (orphaned IN (0, 1)),
      start_line INTEGER NOT NULL DEFAULT 1,
      end_line INTEGER NOT NULL DEFAULT 1,
      content TEXT NOT NULL,
      resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      edited_at TEXT
    );
    CREATE INDEX IF NOT EXISTS comments_project_file ON comments(project_id, file_path);
    CREATE INDEX IF NOT EXISTS comments_project_resolved ON comments(project_id, resolved);

    CREATE TABLE IF NOT EXISTS comment_replies (
      id TEXT PRIMARY KEY,
      comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
      author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      edited_at TEXT
    );
    CREATE INDEX IF NOT EXISTS comment_replies_comment_id ON comment_replies(comment_id, created_at);

    -- Mentions are personal notification records, rather than a mutable
    -- counter on comments or projects.  This makes unread state naturally
    -- per user and lets resolving one thread clear its existing notifications.
    CREATE TABLE IF NOT EXISTS comment_mentions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      comment_id TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
      reply_id TEXT REFERENCES comment_replies(id) ON DELETE CASCADE,
      mentioned_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      mentioned_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      read_at TEXT,
      read_reason TEXT CHECK (read_reason IN ('opened', 'resolved', 'manual')),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS comment_mentions_receiver_unread
      ON comment_mentions(mentioned_user_id, project_id, created_at DESC)
      WHERE read_at IS NULL;
    CREATE INDEX IF NOT EXISTS comment_mentions_comment_id ON comment_mentions(comment_id);
    CREATE UNIQUE INDEX IF NOT EXISTS comment_mentions_source_recipient
      ON comment_mentions(comment_id, IFNULL(reply_id, ''), mentioned_user_id);

    CREATE TABLE IF NOT EXISTS compile_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      requested_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      main_file TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
      log TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS compile_runs_project_created ON compile_runs(project_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS project_history_versions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      reason TEXT NOT NULL CHECK (reason IN ('initial', 'autosave', 'file', 'settings', 'git', 'restore', 'checkpoint')),
      label TEXT,
      manifest_json TEXT NOT NULL,
      changed_paths_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS project_history_versions_project_created
      ON project_history_versions(project_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS project_history_state (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      manifest_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    -- Recovery snapshots and collaborative edit records serve different
    -- purposes. Snapshots are content-addressed restore points; these rows
    -- retain the ordered, author-attributed text changes that led to the
    -- current source, so a selected range can show who changed it.
    CREATE TABLE IF NOT EXISTS project_edit_segments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      author_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      kind TEXT NOT NULL CHECK (kind IN ('edit', 'format')),
      before_hash TEXT NOT NULL,
      after_hash TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      steps_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS project_edit_segments_project_file_updated
      ON project_edit_segments(project_id, file_path, updated_at DESC);

    -- Records the newest missing delta per file after retention drops an edit
    -- segment. Selection history uses it to stop at a known boundary instead
    -- of presenting an incomplete attribution as a full edit trail.
    CREATE TABLE IF NOT EXISTS project_edit_history_boundaries (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      file_path TEXT NOT NULL,
      after_hash TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, file_path)
    );

    CREATE TABLE IF NOT EXISTS project_dictionary_words (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      word TEXT NOT NULL COLLATE NOCASE,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, word)
    );
    CREATE INDEX IF NOT EXISTS project_dictionary_words_project_id ON project_dictionary_words(project_id);

    CREATE TABLE IF NOT EXISTS citation_library_entries (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      citation_key TEXT NOT NULL COLLATE NOCASE,
      entry_type TEXT NOT NULL,
      bibtex TEXT NOT NULL,
      title TEXT,
      authors TEXT,
      year TEXT,
      revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (user_id, citation_key)
    );
    CREATE INDEX IF NOT EXISTS citation_library_entries_user_updated
      ON citation_library_entries(user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS citation_library_tags (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      color TEXT NOT NULL CHECK (color IN ('red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray')),
      created_at TEXT NOT NULL,
      UNIQUE (user_id, name)
    );
    CREATE TABLE IF NOT EXISTS citation_library_entry_tags (
      entry_id TEXT NOT NULL REFERENCES citation_library_entries(id) ON DELETE CASCADE,
      tag_id TEXT NOT NULL REFERENCES citation_library_tags(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (entry_id, tag_id)
    );
    CREATE INDEX IF NOT EXISTS citation_library_entry_tags_tag_id ON citation_library_entry_tags(tag_id);

    CREATE TABLE IF NOT EXISTS project_git_settings (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      token_ciphertext TEXT,
      github_login TEXT,
      remote_url TEXT,
      repository_name TEXT,
      repository_html_url TEXT,
      default_branch TEXT NOT NULL DEFAULT 'main',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const editColumns = db.prepare("PRAGMA table_info(project_edit_segments)").all() as Array<{ name: string }>;
  if (!editColumns.some((column) => column.name === "steps_bytes")) {
    db.exec("ALTER TABLE project_edit_segments ADD COLUMN steps_bytes INTEGER NOT NULL DEFAULT 0");
    if (context.backfillEditSegmentBytes) {
      db.exec("UPDATE project_edit_segments SET steps_bytes = LENGTH(CAST(steps_json AS BLOB))");
    }
  }
  const projectColumns = db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
  if (!projectColumns.some((column) => column.name === "latexmkrc")) {
    db.exec("ALTER TABLE projects ADD COLUMN latexmkrc TEXT");
  }
  if (!projectColumns.some((column) => column.name === "last_modified_by")) {
    db.exec("ALTER TABLE projects ADD COLUMN last_modified_by TEXT REFERENCES users(id) ON DELETE SET NULL");
  }
  if (!projectColumns.some((column) => column.name === "icon")) {
    db.exec("ALTER TABLE projects ADD COLUMN icon TEXT");
  }
  const commentColumns = db.prepare("PRAGMA table_info(comments)").all() as Array<{ name: string }>;
  const additions = [
    ["start_offset", "INTEGER NOT NULL DEFAULT 0"],
    ["end_offset", "INTEGER NOT NULL DEFAULT 0"],
    ["context_before", "TEXT NOT NULL DEFAULT ''"],
    ["context_after", "TEXT NOT NULL DEFAULT ''"],
    ["orphaned", "INTEGER NOT NULL DEFAULT 0"],
    ["edited_at", "TEXT"]
  ] as const;
  for (const [name, definition] of additions) {
    if (!commentColumns.some((column) => column.name === name)) {
      db.exec(`ALTER TABLE comments ADD COLUMN ${name} ${definition}`);
    }
  }
  const replyColumns = db.prepare("PRAGMA table_info(comment_replies)").all() as Array<{ name: string }>;
  if (!replyColumns.some((column) => column.name === "edited_at")) {
    db.exec("ALTER TABLE comment_replies ADD COLUMN edited_at TEXT");
  }
  const userColumns = db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
  if (!userColumns.some((column) => column.name === "can_create_projects")) {
    db.exec("ALTER TABLE users ADD COLUMN can_create_projects INTEGER NOT NULL DEFAULT 0");
  }
  const compileRunColumns = db.prepare("PRAGMA table_info(compile_runs)").all() as Array<{ name: string }>;
  if (!compileRunColumns.some((column) => column.name === "main_file")) {
    db.exec("ALTER TABLE compile_runs ADD COLUMN main_file TEXT NOT NULL DEFAULT ''");
  }
  const citationColumns = db.prepare("PRAGMA table_info(citation_library_entries)").all() as Array<{ name: string }>;
  if (!citationColumns.some((column) => column.name === "revision")) {
    db.exec("ALTER TABLE citation_library_entries ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS compile_runs_project_main_created
      ON compile_runs(project_id, main_file, created_at DESC);
  `);

  if (context.backfillProjectLastModifiedBy) {
    db.exec("UPDATE projects SET last_modified_by = owner_id WHERE last_modified_by IS NULL");
  }
  if (context.backfillAdminCanCreateProjects) {
    db.exec("UPDATE users SET can_create_projects = 1 WHERE role = 'admin'");
  }
  if (context.backfillCompileRunMainFile) {
    db.exec(`UPDATE compile_runs SET main_file = COALESCE(
      (SELECT project.main_file FROM projects project WHERE project.id = compile_runs.project_id), ''
    ) WHERE main_file = ''`);
  }

  if (!context.migrateLegacyProjectTags) return;
  db.exec(`
    INSERT OR IGNORE INTO tags (id, name, color, created_by, created_at, updated_at)
    SELECT legacy.id, legacy.name, legacy.color, p.owner_id, legacy.created_at, legacy.created_at
    FROM project_tags legacy
    JOIN projects p ON p.id = legacy.project_id
    WHERE legacy.id = (
      SELECT first_tag.id FROM project_tags first_tag
      WHERE first_tag.name = legacy.name COLLATE NOCASE
      ORDER BY first_tag.created_at, first_tag.id LIMIT 1
    );

    INSERT OR IGNORE INTO project_tag_links (project_id, tag_id, created_at)
    SELECT legacy.project_id, tag.id, legacy.created_at
    FROM project_tags legacy
    JOIN tags tag ON tag.name = legacy.name COLLATE NOCASE;

    INSERT OR IGNORE INTO user_tags (id, user_id, name, color, created_at, updated_at)
    SELECT legacy.id, project.owner_id, legacy.name, legacy.color, legacy.created_at, legacy.created_at
    FROM project_tags legacy
    JOIN projects project ON project.id = legacy.project_id
    WHERE legacy.id = (
      SELECT first_tag.id FROM project_tags first_tag
      JOIN projects first_project ON first_project.id = first_tag.project_id
      WHERE first_project.owner_id = project.owner_id
        AND first_tag.name = legacy.name COLLATE NOCASE
      ORDER BY first_tag.created_at, first_tag.id LIMIT 1
    );

    INSERT OR IGNORE INTO user_project_tag_links (project_id, tag_id, created_at)
    SELECT legacy.project_id, user_tag.id, legacy.created_at
    FROM project_tags legacy
    JOIN projects project ON project.id = legacy.project_id
    JOIN user_tags user_tag ON user_tag.user_id = project.owner_id
      AND user_tag.name = legacy.name COLLATE NOCASE;

    INSERT OR IGNORE INTO user_tags (id, user_id, name, color, created_at, updated_at)
    SELECT tag.id, tag.created_by, tag.name, tag.color, tag.created_at, tag.updated_at
    FROM tags tag WHERE tag.created_by IS NOT NULL;

    INSERT OR IGNORE INTO user_project_tag_links (project_id, tag_id, created_at)
    SELECT link.project_id, link.tag_id, link.created_at
    FROM project_tag_links link JOIN user_tags user_tag ON user_tag.id = link.tag_id;
  `);
}

/** Remove sessions that can no longer authenticate any request. */
export function pruneExpiredSessions(db: DatabaseConnection, asOf = new Date().toISOString()): number {
  return db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(asOf).changes;
}

export function activeAdminCount(db: DatabaseConnection): number {
  const row = db.prepare(
    "SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND disabled = 0"
  ).get() as { count: number };
  return Number(row.count);
}
