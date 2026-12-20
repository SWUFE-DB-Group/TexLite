import { createTestConfig } from "./helpers/testConfig";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeDiff } from "@sanity/diff-match-patch";
import type { Config } from "../src/server/config.js";
import { openDatabase, type DatabaseConnection } from "../src/server/db.js";
import { createSourceAnchor, reanchorFileComments, type SourceCommentEdit } from "../src/server/anchors.js";

describe("source comment anchors", () => {
  const fixtures: Array<{ root: string; db: DatabaseConnection }> = [];

  afterEach(() => {
    for (const fixture of fixtures.splice(0)) {
      fixture.db.close();
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("marks a comment orphaned when a selected range is replaced", () => {
    const fixture = createFixture();
    const oldSource = "before\nalpha target\nafter\n";
    const selectedText = "alpha";
    const startOffset = oldSource.indexOf(selectedText);
    fixture.db.prepare("INSERT INTO comments (id, project_id, file_path, selected_text, start_offset, end_offset, context_before, context_after, content, created_at, updated_at) VALUES ('comment-1', 'project-1', 'main.tex', ?, ?, ?, ?, ?, 'Review', ?, ?)")
      .run(selectedText, startOffset, startOffset + selectedText.length,
        oldSource.slice(Math.max(0, startOffset - 48), startOffset),
        oldSource.slice(startOffset + selectedText.length, startOffset + selectedText.length + 48),
        new Date().toISOString(), new Date().toISOString());

    reanchorFileComments(fixture.db, "project-1", "main.tex", oldSource, "before\nbeta target\nafter\n");

    const row = fixture.db.prepare("SELECT selected_text, orphaned, start_offset, end_offset FROM comments WHERE id = 'comment-1'").get() as {
      selected_text: string; orphaned: number; start_offset: number; end_offset: number;
    };
    expect(row).toMatchObject({ selected_text: selectedText, orphaned: 1 });
    expect(row.end_offset).toBeGreaterThanOrEqual(row.start_offset);
  });

  it("does not relocate repeated text without matching context", () => {
    const fixture = createFixture();
    const oldSource = "first needle\nsecond context\n";
    const selectedText = "needle";
    const startOffset = oldSource.indexOf(selectedText);
    fixture.db.prepare("INSERT INTO comments (id, project_id, file_path, selected_text, start_offset, end_offset, context_before, context_after, content, created_at, updated_at) VALUES ('comment-2', 'project-1', 'main.tex', ?, ?, ?, ?, ?, 'Review', ?, ?)")
      .run(selectedText, startOffset, startOffset + selectedText.length,
        oldSource.slice(Math.max(0, startOffset - 48), startOffset),
        oldSource.slice(startOffset + selectedText.length, startOffset + selectedText.length + 48),
        new Date().toISOString(), new Date().toISOString());

    // The selected occurrence was replaced, while an unrelated duplicate was
    // introduced elsewhere without the original context.
    reanchorFileComments(fixture.db, "project-1", "main.tex", oldSource, "first replacement\nother needle\n");

    const row = fixture.db.prepare("SELECT selected_text, orphaned FROM comments WHERE id = 'comment-2'").get() as {
      selected_text: string; orphaned: number;
    };
    expect(row).toMatchObject({ selected_text: selectedText, orphaned: 1 });
  });

  it("keeps a stale anchor orphaned when its old source no longer matches", () => {
    const fixture = createFixture();
    const oldSource = "current text\n";
    fixture.db.prepare("INSERT INTO comments (id, project_id, file_path, selected_text, start_offset, end_offset, context_before, context_after, content, created_at, updated_at) VALUES ('comment-3', 'project-1', 'main.tex', 'missing', 0, 7, '', '', 'Review', ?, ?)")
      .run(new Date().toISOString(), new Date().toISOString());

    reanchorFileComments(fixture.db, "project-1", "main.tex", oldSource, "missing text\n");

    const row = fixture.db.prepare("SELECT selected_text, orphaned FROM comments WHERE id = 'comment-3'").get() as {
      selected_text: string; orphaned: number;
    };
    expect(row).toMatchObject({ selected_text: "missing", orphaned: 1 });
  });

  it.each([false, true])("maps Unicode offsets through the diff fallback (incomplete edit chain: %s)", (incompleteChain) => {
    const fixture = createFixture();
    const source = "中文 😀\nWe use large models.\n";
    const id = insertComment(fixture.db, source, "large models");
    const changed = "前言 𠀀\n" + source.replace("😀", "😁").replace("large models", "large language models");
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, changed,
      incompleteChain ? [[{ from: 0, to: 0, insert: "incomplete", insertLength: 10 }]] : undefined);
    const from = changed.indexOf("large language models");
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 0, selected_text: "large language models", start_offset: from, end_offset: from + 21 });
  });

  it("keeps an unchanged astral character anchored when nearby Unicode edits require a diff fallback", () => {
    const fixture = createFixture();
    const source = "Start 😁𠀁😁 end.";
    const id = insertComment(fixture.db, source, "𠀁");
    const changed = "Start 😀𠀁a𠀀 end.";
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, changed);
    const from = changed.indexOf("𠀁");
    expect(anchorRow(fixture.db, id)).toMatchObject({
      orphaned: 0, selected_text: "𠀁", start_offset: from, end_offset: from + 2
    });
  });

  it.each([false, true])("does not move a deleted quote to an existing duplicate (actual edits: %s)", (actualEdits) => {
    const fixture = createFixture();
    const source = "Before target after.\nBefore target after.\n";
    const id = insertComment(fixture.db, source, "target");
    const from = source.indexOf("target");
    const deleted = source.slice(0, from) + source.slice(from + 6);
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, deleted,
      actualEdits ? [[{ from, to: from + 6, insert: "", insertLength: 0 }]] : undefined);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 1, selected_text: "target" });

    const unrelated = "% note\n" + deleted;
    reanchorFileComments(fixture.db, "project-1", "main.tex", deleted, unrelated,
      actualEdits ? [[{ from: 0, to: 0, insert: "% note\n", insertLength: 7 }]] : undefined);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 1, selected_text: "target" });

    const restored = "% note\n" + source;
    reanchorFileComments(fixture.db, "project-1", "main.tex", unrelated, restored,
      actualEdits ? [[{ from: from + 7, to: from + 7, insert: "target", insertLength: 6 }]] : undefined);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 0, start_offset: from + 7, end_offset: from + 13 });
  });

  it("recovers a quote when deleting an extra character completes a partial restoration", () => {
    const fixture = createFixture();
    const source = "Before target after.\nBefore target after.\n";
    const id = insertComment(fixture.db, source, "target");
    const from = source.indexOf("target");
    const replaced = source.slice(0, from) + "tarXget" + source.slice(from + 6);
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, replaced,
      [[{ from, to: from + 6, insert: "tarXget", insertLength: 7 }]]);
    expect(anchorRow(fixture.db, id).orphaned).toBe(1);
    reanchorFileComments(fixture.db, "project-1", "main.tex", replaced, source,
      [[{ from: from + 3, to: from + 4, insert: "", insertLength: 0 }]]);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 0, start_offset: from, end_offset: from + 6 });
  });

  it.each([
    ["before\nalpha target\nafter\n", "before\nalXpha target\nafter\n", "alpha", "alXpha"],
    ["before\nalpha target\nafter\n", "before\nblpha target\nafter\n", "alpha", "blpha"],
    ["before\nalpha target\nafter\n", "before\nalphX target\nafter\n", "alpha", "alphX"],
    ["before\nalpha target\nafter\n", "before\nalpha target\nafter\n", "alpha", "alpha"],
    ["before\nalpha target\nafter\n", "prefix\nbefore\nalpha new target\nafter\n", "alpha target", "alpha new target"],
    ["before\nalpha target\nafter\n", "before\nalpha\nafter\n", "alpha target", "alpha"]
  ])("follows partial edits to the selected source: %s -> %s", (before, after, selected, expected) => {
    const fixture = createFixture();
    const id = insertComment(fixture.db, before, selected);
    reanchorFileComments(fixture.db, "project-1", "main.tex", before, after);
    const row = anchorRow(fixture.db, id);
    expect(row).toMatchObject({ orphaned: 0, selected_text: expected, start_offset: after.indexOf(expected), end_offset: after.indexOf(expected) + expected.length });
  });

  it.each(["before\nother target\nafter\n", "before\n target\nafter\n", ""])("restores a quote after replacement/deletion followed by undo: %j", (replaced) => {
    const fixture = createFixture();
    const source = "before\nneedle target\nafter\n";
    const id = insertComment(fixture.db, source, "needle");
    const original = anchorRow(fixture.db, id);
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, replaced);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 1, selected_text: "needle", context_before: original.context_before, context_after: original.context_after });
    reanchorFileComments(fixture.db, "project-1", "main.tex", replaced, source);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 0, selected_text: "needle", start_offset: source.indexOf("needle"), end_offset: source.indexOf("needle") + 6 });
  });

  it("retains recovery context across unrelated saves and a database reopen", () => {
    const fixture = createFixture();
    const source = "before\nneedle target\nafter\n";
    const id = insertComment(fixture.db, source, "needle");
    let current = source.replace("needle", "");
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, current);
    const snapshot = anchorRow(fixture.db, id);
    for (const prefix of ["% note\n", "% another\n"]) {
      const next = prefix + current;
      reanchorFileComments(fixture.db, "project-1", "main.tex", current, next);
      current = next;
      expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 1, selected_text: "needle", context_before: snapshot.context_before, context_after: snapshot.context_after });
    }
    fixture.db.close();
    fixture.db = openDatabase(fixture.config);
    const restored = current.replace(" target", "needle target");
    reanchorFileComments(fixture.db, "project-1", "main.tex", current, restored);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 0, start_offset: restored.indexOf("needle") });
  });

  it("uses actual whole-range replacements even when most characters stay identical", () => {
    const fixture = createFixture();
    const source = "before\nlarge models\nafter\n";
    const id = insertComment(fixture.db, source, "large models");
    const from = source.indexOf("large models");
    const replaced = source.replace("large models", "small models");
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, replaced,
      [[{ from, to: from + 12, insert: "small models", insertLength: 12 }]]);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 1, selected_text: "large models" });
    const partial = replaced.replace("small models", "large model");
    reanchorFileComments(fixture.db, "project-1", "main.tex", replaced, partial);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 1, selected_text: "large models" });
    reanchorFileComments(fixture.db, "project-1", "main.tex", partial, source);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 0, start_offset: from, end_offset: from + 12 });
  });

  it.each(["$x^", "  \\item Second one"])("does not stretch %j across an unrelated externally rewritten document", (selected) => {
    const fixture = createFixture();
    const source = "\\documentclass{article}\n\\begin{document}\n\\section{Introduction}\nStart writing here.\n\\begin{itemize}\n  \\item First item $x^10$\n  \\item Second one\n\\end{itemize}\nask me anything\n\\end{document}\n";
    const changed = "\\documentclass{article}\n\\begin{document}\n\\section{Features}\nProjects support folders, ZIP import/export, sharing and a private citation library. Editing is based on CodeMirror, with LaTeX and BibTeX highlighting, completion, SyncTeX navigation and optional Vim mode. Real-time collaboration is built on Yjs, with comments, replies and reviewer permissions.\n\\end{document}\n";
    const id = insertComment(fixture.db, source, selected);
    const original = anchorRow(fixture.db, id);
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, changed, [inferredEdits(source, changed)]);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 1, selected_text: selected,
      context_before: original.context_before, context_after: original.context_after });
    const partial = source.replace(selected, selected.slice(0, -1));
    reanchorFileComments(fixture.db, "project-1", "main.tex", changed, partial, [inferredEdits(changed, partial)]);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 1, selected_text: selected });
    reanchorFileComments(fixture.db, "project-1", "main.tex", partial, source, [inferredEdits(partial, source)]);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 0, selected_text: selected,
      start_offset: source.indexOf(selected), end_offset: source.indexOf(selected) + selected.length });
  });

  it.each([false, true])("rejects scattered retained letters, not just low total retention (inferred batch: %s)", (batch) => {
    const fixture = createFixture();
    const source = "Before abcdefghij after.";
    const changed = "Before a1b2c3d4e5f6g7h8i9j0 after.";
    const id = insertComment(fixture.db, source, "abcdefghij");
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, changed, batch ? [inferredEdits(source, changed)] : undefined);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 1, selected_text: "abcdefghij" });
  });

  it.each([
    ["We use large models.", "We use large language models."],
    ["We use large models.", "We use small models."],
    ["我们使用大型语言模型。", "我们使用较大的语言模型。"],
    ["alpha target", "alpha\n    target"]
  ])("keeps recognizable agent edits and whitespace-only formatting: %s", (selected, replacement) => {
    const fixture = createFixture();
    const source = `Before\n${selected}\nAfter`;
    const changed = `Before\n${replacement}\nAfter`;
    const id = insertComment(fixture.db, source, selected);
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, changed, [inferredEdits(source, changed)]);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 0, selected_text: replacement });
  });

  it.each([false, true])("distinguishes a real partial edit from a guessed short-word replacement (inferred: %s)", (inferred) => {
    const fixture = createFixture();
    const source = "Before cat after.";
    const id = insertComment(fixture.db, source, "cat");
    const from = source.indexOf("cat") + 1;
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, source.replace("cat", "cut"),
      [[{ from, to: from + 1, insert: "u", insertLength: 1, inferred }]]);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: inferred ? 1 : 0, selected_text: inferred ? "cat" : "cut" });
  });

  it("replays partial edits before a full replacement in the same save window", () => {
    const fixture = createFixture();
    const source = "before\nlarge models\nafter\n";
    const id = insertComment(fixture.db, source, "large models");
    const from = source.indexOf("large models");
    const replaced = source.replace("large models", "small models");
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, replaced, [
      [{ from: from + 5, to: from + 5, insert: " language", insertLength: 9 }],
      [{ from, to: from + 21, insert: "small models", insertLength: 12 }]
    ]);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 1, selected_text: "large language models" });
    const restored = source.replace("large models", "large language models");
    reanchorFileComments(fixture.db, "project-1", "main.tex", replaced, restored);
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 0, selected_text: "large language models" });
  });

  it("restores a whole-file selection with no surrounding context only after an exact undo", () => {
    const fixture = createFixture();
    const id = insertComment(fixture.db, "original manuscript", "original manuscript");
    reanchorFileComments(fixture.db, "project-1", "main.tex", "original manuscript", "");
    reanchorFileComments(fixture.db, "project-1", "main.tex", "", "another original manuscript elsewhere");
    expect(anchorRow(fixture.db, id).orphaned).toBe(1);
    reanchorFileComments(fixture.db, "project-1", "main.tex", "another original manuscript elsewhere", "original manuscript");
    expect(anchorRow(fixture.db, id)).toMatchObject({ orphaned: 0, start_offset: 0, end_offset: 19 });
  });

  it("replays 1,000 edit batches across a 1 MB document with orphaned and attached comments without O(K*C*N) stalls", () => {
    const fixture = createFixture();
    const line = "Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor.\n";
    const source = line.repeat(Math.ceil((1024 * 1024) / line.length));
    const earlyPos = 120;
    const latePos = 900_000;
    const insertAt = 500_000;

    // 5 orphaned comments that do not match the edit, plus 1 orphaned comment restored mid-chain.
    for (let i = 0; i < 5; i += 1) {
      const a = createSourceAnchor(source, 200 + i * 100, 220 + i * 100);
      fixture.db.prepare(`INSERT INTO comments (id, project_id, file_path, selected_text, start_offset, end_offset,
        context_before, context_after, orphaned, content, created_at, updated_at)
        VALUES (?, 'project-1', 'main.tex', ?, ?, ?, ?, ?, 1, 'Orphaned', '2026-01-01', '2026-01-01')`)
        .run(`orphan-${i}`, `deleted-quote-${i}-missing`, a.startOffset, a.endOffset, a.contextBefore, a.contextAfter);
    }
    const restoredTarget = "RESTORED_QUOTE_MARKER";
    const restoredCtxBefore = source.slice(insertAt - 48, insertAt);
    const restoredCtxAfter = source.slice(insertAt, insertAt + 48);
    fixture.db.prepare(`INSERT INTO comments (id, project_id, file_path, selected_text, start_offset, end_offset,
      context_before, context_after, orphaned, content, created_at, updated_at)
      VALUES ('restored', 'project-1', 'main.tex', ?, ?, ?, ?, ?, 1, 'Restored', '2026-01-01', '2026-01-01')`)
      .run(restoredTarget, insertAt, insertAt, restoredCtxBefore, restoredCtxAfter);

    const earlyAnchor = createSourceAnchor(source, earlyPos, earlyPos + 15);
    const lateAnchor = createSourceAnchor(source, latePos, latePos + 15);
    for (const [id, anchor] of [["early", earlyAnchor], ["late", lateAnchor]] as const) {
      fixture.db.prepare(`INSERT INTO comments (id, project_id, file_path, selected_text, start_offset, end_offset,
        context_before, context_after, orphaned, content, created_at, updated_at)
        VALUES (?, 'project-1', 'main.tex', ?, ?, ?, ?, ?, 0, 'Attached', '2026-01-01', '2026-01-01')`)
        .run(id, anchor.selectedText, anchor.startOffset, anchor.endOffset, anchor.contextBefore, anchor.contextAfter);
    }

    const batches: SourceCommentEdit[][] = [];
    let inserted = "";
    // Batch 0 restores the orphaned quote, followed by 999 single-character edits after it.
    batches.push([{ from: insertAt, to: insertAt, insert: restoredTarget, insertLength: restoredTarget.length }]);
    inserted += restoredTarget;
    for (let i = 0; i < 999; i += 1) {
      const ch = String.fromCharCode(97 + (i % 26));
      const pos = insertAt + inserted.length;
      batches.push([{ from: pos, to: pos, insert: ch, insertLength: 1 }]);
      inserted += ch;
    }
    const after = source.slice(0, insertAt) + inserted + source.slice(insertAt);

    const started = performance.now();
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, after, batches);
    expect(performance.now() - started).toBeLessThan(1_000);

    expect(anchorRow(fixture.db, "early")).toMatchObject({
      orphaned: 0, start_offset: earlyPos, end_offset: earlyPos + 15, selected_text: earlyAnchor.selectedText
    });
    expect(anchorRow(fixture.db, "late")).toMatchObject({
      orphaned: 0,
      start_offset: latePos + inserted.length,
      end_offset: latePos + inserted.length + 15,
      selected_text: lateAnchor.selectedText
    });
    expect(anchorRow(fixture.db, "restored")).toMatchObject({
      orphaned: 0,
      start_offset: insertAt,
      end_offset: insertAt + restoredTarget.length,
      selected_text: restoredTarget
    });
    for (let i = 0; i < 5; i += 1) {
      expect(anchorRow(fixture.db, `orphan-${i}`).orphaned).toBe(1);
    }
  });

  it("refreshes anchor context for edits inside the 48-char boundary and falls back on malformed edit chains", () => {
    const fixture = createFixture();
    const prefix = "A".repeat(60);
    const suffix = "Z".repeat(60);
    const source = `${prefix}TARGET${suffix}`;
    const id = insertComment(fixture.db, source, "TARGET");
    const targetStart = 60;
    const targetEnd = 66;
    // Batch 0: edit outside [start - 48, end + 48] (at index 0).
    // Batch 1: edit right inside contextBefore (at start - 47 -> index 14 after +1 shift).
    // Batch 2: edit right inside contextAfter (at end + 47 -> index 115 after +2 shifts).
    const batches: SourceCommentEdit[][] = [
      [{ from: 0, to: 0, insert: "!", insertLength: 1 }],
      [{ from: targetStart + 1 - 47, to: targetStart + 1 - 47, insert: "B", insertLength: 1 }],
      [{ from: targetEnd + 2 + 47, to: targetEnd + 2 + 47, insert: "Y", insertLength: 1 }]
    ];
    let expected = `!${source}`;
    expected = `${expected.slice(0, targetStart + 1 - 47)}B${expected.slice(targetStart + 1 - 47)}`;
    expected = `${expected.slice(0, targetEnd + 2 + 47)}Y${expected.slice(targetEnd + 2 + 47)}`;
    reanchorFileComments(fixture.db, "project-1", "main.tex", source, expected, batches);
    const row = anchorRow(fixture.db, id);
    expect(row.orphaned).toBe(0);
    expect(row.start_offset).toBe(targetStart + 2);
    expect(row.end_offset).toBe(targetEnd + 2);
    expect(row.context_before).toBe(expected.slice(row.start_offset - 48, row.start_offset));
    expect(row.context_after).toBe(expected.slice(row.end_offset, row.end_offset + 48));
    expect(row.context_before).toContain("B");
    expect(row.context_after).toContain("Y");

    // Out-of-bounds edit batch must cleanly fall back to diffing old/new snapshots.
    const next = `PREFIX\n${expected}`;
    reanchorFileComments(fixture.db, "project-1", "main.tex", expected, next, [
      [{ from: expected.length + 50, to: expected.length + 55, insert: "bad", insertLength: 3 }]
    ]);
    expect(anchorRow(fixture.db, id)).toMatchObject({
      orphaned: 0,
      start_offset: next.indexOf("TARGET"),
      end_offset: next.indexOf("TARGET") + 6
    });
  });

  function insertComment(db: DatabaseConnection, source: string, selected: string): string {
    const id = "tracked-comment";
    const anchor = createSourceAnchor(source, source.indexOf(selected), source.indexOf(selected) + selected.length);
    db.prepare(`INSERT INTO comments (id, project_id, file_path, selected_text, start_offset, end_offset,
      context_before, context_after, content, created_at, updated_at) VALUES (?, 'project-1', 'main.tex', ?, ?, ?, ?, ?, 'Review', ?, ?)`)
      .run(id, anchor.selectedText, anchor.startOffset, anchor.endOffset, anchor.contextBefore, anchor.contextAfter,
        new Date().toISOString(), new Date().toISOString());
    return id;
  }

  // Deliberately uncleaned, matching external imports' Yjs operation stream.
  function inferredEdits(before: string, after: string): SourceCommentEdit[] {
    const edits: SourceCommentEdit[] = [];
    let offset = 0;
    for (const [kind, value] of makeDiff(before, after, { checkLines: true, timeout: 1 })) {
      if (kind === 0) offset += value.length;
      else if (kind === -1) {
        edits.push({ from: offset, to: offset + value.length, insert: "", insertLength: 0, inferred: true });
        offset += value.length;
      } else edits.push({ from: offset, to: offset, insert: value, insertLength: value.length, inferred: true });
    }
    return edits;
  }

  function anchorRow(db: DatabaseConnection, id: string) {
    return db.prepare("SELECT selected_text, orphaned, start_offset, end_offset, context_before, context_after FROM comments WHERE id = ?").get(id) as {
      selected_text: string; orphaned: number; start_offset: number; end_offset: number; context_before: string; context_after: string;
    };
  }

  function createFixture(): { root: string; db: DatabaseConnection; config: Config } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-anchors-"));
    const config: Config = createTestConfig(root, { siteName: "Anchor Test" });
    const db = openDatabase(config);
    db.prepare("INSERT INTO users (id, username, display_name, password_hash, role, disabled, must_change_password, can_create_projects, created_at) VALUES ('user-1', 'owner', 'Owner', 'hash', 'admin', 0, 0, 1, '2026-01-01T00:00:00.000Z')").run();
    db.prepare("INSERT INTO projects (id, owner_id, last_modified_by, name, main_file, latexmkrc, engine, created_at, updated_at) VALUES ('project-1', 'user-1', 'user-1', 'Paper', 'main.tex', NULL, 'xelatex', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')").run();
    const fixture = { root, db, config };
    fixtures.push(fixture);
    return fixture;
  }
});
