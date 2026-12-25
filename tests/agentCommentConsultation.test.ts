import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/server/app.js";
import { AgentRegistry } from "../src/server/agents/registry.js";
import { parseConsultationOutput, runAgentConsultation } from "../src/server/agents/adapters/consultation.js";
import { verifyReviewOutput } from "../src/server/agents/commentReview.js";
import type { AgentReviewOptions, AgentReviewResult } from "../src/shared/agentCommentReview.js";
import { openDatabase, type DatabaseConnection } from "../src/server/db.js";
import { sourceRoot } from "../src/server/files.js";
import { createSessionToken } from "../src/server/security.js";
import { createTestConfig } from "./helpers/testConfig";

it("extracts answers from four batch protocols without exposing reasoning or tool output", () => {
  const jsonl = (...events: object[]) => events.map(event => JSON.stringify(event)).join("\n");
  expect(parseConsultationOutput("codex", jsonl(
    { type: "item.completed", item: { type: "reasoning", text: "Not the answer" } },
    { type: "item.completed", item: { type: "agent_message", text: "Codex answer" } }, { type: "turn.completed" }
  ))).toBe("Codex answer");
  expect(parseConsultationOutput("claude", JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Claude answer" }))).toBe("Claude answer");
  expect(parseConsultationOutput("opencode", jsonl(
    { type: "step_start" }, { type: "tool_use", part: { output: "Not the answer" } }, { type: "text", part: { text: "OpenCode answer" } }
  ))).toBe("OpenCode answer");
  expect(parseConsultationOutput("agy", jsonl(
    { event: "step_update" }, { event: "result", result: { status: "SUCCESS", response: "Antigravity answer" } }
  ))).toBe("Antigravity answer");
  expect(() => parseConsultationOutput("agy", jsonl({ event: "result", result: { status: "ERROR", response: "partial" } }))).toThrow();
  expect(() => parseConsultationOutput("codex", jsonl({ type: "item.completed", item: { type: "agent_message", text: "partial" } }))).toThrow();
});

it.skipIf(process.platform === "win32")("sends the prompt over stdin to a disposable CLI process, not through command arguments", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-consultation-cli-"));
  const executable = path.join(dir, "fake-codex");
  const hostHome = path.join(dir, "host-codex");
  fs.mkdirSync(hostHome);
  vi.stubEnv("CODEX_HOME", hostHome);
  try {
    fs.writeFileSync(executable, "#!/usr/bin/env node\n" + [
      'const args = process.argv.slice(2);',
      'if (!args.includes("read-only") || !args.includes("--ephemeral") || !args.includes("--ignore-user-config")) process.exit(2);',
      'if (args.join(" ").includes("Private commentary")) process.exit(3);',
      'let text = ""; for await (const chunk of process.stdin) text += chunk;',
      'if (text !== "Private commentary\\nSecond line") process.exit(4);',
      'console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"Batch answer"}}));',
      'console.log(JSON.stringify({type:"turn.completed"}));'
    ].join("\n"), { mode: 0o700 });
    const registry = new AgentRegistry(() => executable);
    const authorize = vi.fn();
    expect(await runAgentConsultation(registry, "codex", { executable, version: "1.0", features: new Set() },
      "Private commentary\nSecond line", AbortSignal.timeout(5_000), authorize)).toBe("Batch answer");
    expect(authorize).toHaveBeenCalledOnce();
    expect(fs.readdirSync(hostHome)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("anchors repeated quotes only when the reported line identifies one occurrence", () => {
  const quote = "Repeated claim";
  const content = "Support this with a reference.";
  const payload = { drafts: [1, 20, 21, 42].map(line => ({ path: "chapter.tex", quote, line, content })) };
  expect(verifyReviewOutput("```json\n" + JSON.stringify(payload) + "\n```",
    [{ path: "chapter.tex", from: 90, startLine: 20, startColumn: 4, text: quote + " " + quote + "\n" + quote, version: "revision" }]))
    .toMatchObject({ omittedDrafts: 3, drafts: [{ path: "chapter.tex", quote, line: 21, column: 1, from: 92 + quote.length * 2, content }] });
});

describe("one-shot comment consultation", () => {
  let root: string, db: DatabaseConnection, app: FastifyInstance, id: string, commentId: string, source: string;
  const host = "texlite.test";
  const cookies = new Map<string, string>();
  const runner = vi.fn<typeof runAgentConsultation>();
  const registry = new AgentRegistry(() => null);
  const web = (method: "GET" | "POST", url: string, user = "owner", payload?: object, origin = "http://" + host) =>
    app.inject({ method, url, headers: { host, origin, cookie: cookies.get(user) }, ...(payload ? { payload } : {}) });
  const askUrl = () => "/api/projects/" + id + "/comments/" + commentId + "/agent-opinion";
  const reviewUrl = () => "/api/projects/" + id + "/agent-comment-reviews";

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-opinion-"));
    const config = createTestConfig(root);
    db = openDatabase(config);
    for (const user of ["owner", "member"]) {
      db.prepare("INSERT INTO users (id,username,display_name,password_hash,role,can_create_projects,created_at) VALUES (?,?,?,'unused',?,1,'2026-01-01')")
        .run(user, user, user, user === "owner" ? "admin" : "user");
      const session = createSessionToken();
      cookies.set(user, "texlite_session=" + session.token);
      db.prepare("INSERT INTO sessions (id,user_id,expires_at,created_at) VALUES (?,?,'2099-01-01','2026-01-01')").run(session.digest, user);
    }
    db.prepare("UPDATE agent_policy SET allowed = ? WHERE id = 1").run('["codex","claude"]');
    vi.spyOn(registry, "detect").mockImplementation(async agent => ({ executable: agent === "codex" ? "/mock/codex" : null, version: "1.0.0", features: new Set() }));
    runner.mockReset().mockImplementation(async (_registry, _agent, _detected, _prompt, _signal, beforeStart) => {
      beforeStart(); return "Private opinion";
    });
    app = await buildApp(config, db, { logger: false, agents: { registry }, agentConsultation: runner });
    id = (await web("POST", "/api/projects", "owner", { name: "Paper" })).json().project.id;
    const sourceDirectory = sourceRoot(config, id);
    fs.mkdirSync(path.join(sourceDirectory, "sections"));
    source = path.join(sourceDirectory, "sections", "results.tex");
    const manuscript = "Context before the claim.\nOur bound is tight.\nContext after the claim.";
    fs.writeFileSync(source, manuscript);
    const offset = manuscript.indexOf("Our bound");
    commentId = (await web("POST", "/api/projects/" + id + "/comments", "owner", {
      path: "sections/results.tex", startOffset: offset, endOffset: offset + "Our bound is tight.".length,
      content: "Can we justify tightness?"
    })).json().comment.id;
    db.prepare("INSERT INTO project_members (project_id,user_id,permission,created_at) VALUES (?,'member','read','2026-01-01')").run(id);
  });
  afterEach(async () => {
    await app?.close();
    db?.close();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("gathers the exact comment, live file context and replies without a public reply, task or MCP token", async () => {
    expect((await web("GET", askUrl())).json()).toEqual({ agents: ["codex"] });
    const replyUrl = "/api/projects/" + id + "/comments/" + commentId + "/replies";
    expect((await web("POST", replyUrl, "member", { content: "The appendix has the lower bound." })).statusCode).toBe(201);
    const response = await web("POST", askUrl(), "owner", { agentId: "codex" });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.json()).toEqual({ text: "Private opinion", stale: false, commentId, agentId: "codex" });
    const prompt = runner.mock.calls[0][3];
    const payload = JSON.parse(prompt.slice(prompt.indexOf("{")));
    expect(payload.target).toMatchObject({ commentId, sourceFile: "sections/results.tex", message: "Can we justify tightness?", originalSelection: "Our bound is tight." });
    expect(payload.source).toMatchObject({ anchor: "attached", startLine: 2, excerpt: expect.stringContaining("Context before the claim.") });
    expect(payload.replies).toMatchObject([{ text: "The appendix has the lower bound." }]);
    expect(db.prepare("SELECT count(*) AS n FROM comments").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM comment_replies").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM agent_tasks").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM mcp_tokens").get()).toEqual({ n: 0 });
  });

  it("rejects unauthorized users, wrong origins, wrong threads and extra client-supplied context", async () => {
    expect((await web("POST", askUrl(), "member", { agentId: "codex" })).statusCode).toBe(403);
    expect((await web("POST", askUrl(), "owner", { agentId: "codex" }, "https://unrelated.example")).statusCode).toBe(403);
    expect((await web("POST", askUrl(), "owner", { agentId: "opencode" })).statusCode).toBe(403);
    expect((await web("POST", askUrl(), "owner", { agentId: "codex", text: "Untrusted context" })).statusCode).toBe(400);
    const another = (await web("POST", "/api/projects", "owner", { name: "Another" })).json().project.id;
    expect((await web("POST", askUrl().replace(id, another), "owner", { agentId: "codex" })).statusCode).toBe(404);
    expect(runner).not.toHaveBeenCalled();
  });

  it("takes the opinion language from the target comment, with the interface language only as a fallback", async () => {
    const comment = "這個結論是否能補上實驗證據？";
    db.prepare("UPDATE comments SET content = ? WHERE id = ?").run(comment, commentId);
    const replyUrl = "/api/projects/" + id + "/comments/" + commentId + "/replies";
    expect((await web("POST", replyUrl, "member", { content: "Please check the appendix." })).statusCode).toBe(201);
    const response = await app.inject({ method: "POST", url: askUrl(),
      headers: { host, origin: "http://" + host, cookie: cookies.get("owner"), "accept-language": "en" }, payload: { agentId: "codex" } });
    expect(response.statusCode, response.body).toBe(200);
    const prompt = runner.mock.calls[0][3];
    expect(prompt).toContain("same language and, when clear, script or regional variant as the target comment (target.message)");
    expect(prompt).toContain("Do not choose the language from the manuscript source, selected text, or replies.");
    expect(prompt).toContain("If the target comment has no clear language, use the TexLite interface language (en).");
    const payload = JSON.parse(prompt.split("\n").at(-1)!);
    expect(payload).toMatchObject({ target: { message: comment }, source: { excerpt: expect.stringContaining("Our bound is tight.") },
      replies: [{ text: "Please check the appendix." }] });
  });

  it("warns when a reply changes during the request and withholds the result if editing access is revoked", async () => {
    runner.mockImplementationOnce(async () => {
      await web("POST", "/api/projects/" + id + "/comments/" + commentId + "/replies", "member", { content: "New discussion." });
      return "Earlier opinion";
    });
    expect((await web("POST", askUrl(), "owner", { agentId: "codex" })).json()).toMatchObject({ stale: true });
    db.prepare("UPDATE project_members SET permission = 'edit' WHERE project_id = ?").run(id);
    runner.mockImplementationOnce(async () => {
      db.prepare("UPDATE project_members SET permission = 'read' WHERE project_id = ?").run(id);
      return "Should not be returned";
    });
    const revoked = await web("POST", askUrl(), "member", { agentId: "codex" });
    expect(revoked.statusCode).toBe(403);
    expect(revoked.body).not.toContain("Should not be returned");
  });

  it("keeps section suggestions private, verifies their scope and publishes only one explicitly accepted draft", async () => {
    const file = "sections/results.tex";
    fs.writeFileSync(source, [
      "\\section{Earlier}", "Out of scope.", "\\section{Results}", "Longer results matter.",
      "\\subsection{Ablations}", "More explanation here.", "\\section{Conclusion}", "Conclusion secret."
    ].join("\r\n"));
    const choice = await web("GET", reviewUrl() + "?file=" + encodeURIComponent(file));
    expect(choice.statusCode, choice.body).toBe(200);
    const options = choice.json<AgentReviewOptions>();
    expect(options.agents).toEqual(["codex"]);
    const { version, sections } = options.file!;
    expect(sections.map(section => section.title)).toEqual(["Earlier", "Results", "Ablations", "Conclusion"]);
    const payload = { agentId: "codex", scope: { kind: "section", path: file, from: sections[1].from, version }, focus: ["technical", "notation"], note: "Look for a missing baseline." };
    expect((await web("POST", reviewUrl(), "owner", { ...payload, focus: ["experiments"] })).statusCode).toBe(400);
    expect((await web("POST", reviewUrl(), "member", payload)).statusCode).toBe(403);
    expect((await web("POST", reviewUrl(), "owner", payload, "https://invalid.example")).statusCode).toBe(403);
    runner.mockResolvedValueOnce(JSON.stringify({ drafts: [
      { path: file, quote: "Longer results", content: "Report a baseline." },
      { path: file, quote: "More explanation here.", content: "Explain the variants." },
      { path: file, quote: "Conclusion secret.", content: "This quote is outside the scope." },
      { path: "main.tex", quote: "Longer results", content: "This file is outside the scope." }
    ] }));
    const response = await web("POST", reviewUrl(), "owner", payload);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    const review = response.json<AgentReviewResult>();
    expect(review).toMatchObject({ filesReviewed: 1, partial: false, omittedDrafts: 2,
      drafts: [{ line: 4, path: file }, { line: 6, path: file }] });
    const fullPrompt = runner.mock.calls[0][3];
    expect(fullPrompt).toContain("- technical:");
    expect(fullPrompt).toContain("- notation:");
    expect(fullPrompt).not.toContain("- writing:");
    expect(fullPrompt).not.toContain("- logic:");
    const prompt = fullPrompt.split("\n\n").at(-1)!;
    expect(JSON.parse(prompt)).toMatchObject({ scope: "section", focus: payload.focus, note: payload.note,
      files: [{ path: file, startLine: 3, text: expect.stringContaining("More explanation here.") }] });
    expect(prompt).not.toContain("Conclusion secret");
    expect(prompt).not.toContain("Out of scope");
    expect(db.prepare("SELECT count(*) AS n FROM comments").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM mcp_tokens").get()).toEqual({ n: 0 });
    const decideUrl = (index: number) => reviewUrl() + "/" + review.id + "/" + review.drafts[index].id;
    db.prepare("UPDATE project_members SET permission = 'edit' WHERE project_id = ?").run(id);
    expect((await web("POST", decideUrl(0), "member", { decision: "publish" })).statusCode).toBe(404);
    const publication = { decision: "publish" };
    const [first, retry] = await Promise.all([web("POST", decideUrl(0), "owner", publication), web("POST", decideUrl(0), "owner", publication)]);
    expect(first.statusCode, first.body).toBe(200);
    expect(retry.json()).toEqual(first.json());
    expect((await web("POST", decideUrl(1), "owner", { decision: "reject" })).json()).toEqual({ decision: "rejected" });
    expect((await web("POST", decideUrl(1), "owner", publication)).json().code).toBe("AGENT_REVIEW_DECIDED");
    expect(db.prepare("SELECT author_id, selected_text, start_line, content FROM comments WHERE id = ?").get(first.json().commentId))
      .toEqual({ author_id: "owner", selected_text: "Longer results", start_line: 4, content: "Report a baseline." });
    expect(db.prepare("SELECT count(*) AS n FROM comments").get()).toEqual({ n: 2 });
  });

  it("uses the selected comment language independently of the interface and validates the choice", async () => {
    const payload = { agentId: "codex", scope: { kind: "file", path: "sections/results.tex" }, focus: [], note: "Inspect the claim." };
    const submit = (selection: { language?: unknown } = {}) => app.inject({ method: "POST", url: reviewUrl(),
      headers: { host, origin: "http://" + host, cookie: cookies.get("owner"), "accept-language": "zh-TW" },
      payload: { ...payload, ...selection } });
    for (const language of [null, "source", "constructor", "not-supported"]) {
      const response = await submit({ language });
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe("REQUEST_INVALID");
    }
    expect(runner).not.toHaveBeenCalled();
    runner.mockResolvedValue('{"drafts":[]}');
    expect((await submit({ language: "ja" })).statusCode).toBe(200);
    expect(runner.mock.calls[0][3]).toContain("Write every comment body in Japanese");
    expect(runner.mock.calls[0][3]).toContain("Do not translate source quotes.");
    expect((await submit()).statusCode).toBe(200);
    expect(runner.mock.calls[1][3]).toContain("Write every comment body in Traditional Chinese");
  });

  it("does not publish on a changed source revision, even if the quote still occurs", async () => {
    const file = "sections/results.tex";
    runner.mockResolvedValueOnce(JSON.stringify({ drafts: [{ path: file, quote: "Our bound is tight.", content: "Show proof." }] }));
    const response = await web("POST", reviewUrl(), "owner", { agentId: "codex", scope: { kind: "file", path: file }, focus: [], note: "" });
    expect(response.statusCode, response.body).toBe(200);
    const review = response.json<AgentReviewResult>();
    fs.appendFileSync(source, "\nThe proof changes the context.");
    const url = reviewUrl() + "/" + review.id + "/" + review.drafts[0].id;
    const stale = await web("POST", url, "owner", { decision: "publish" });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe("AGENT_REVIEW_SOURCE_CHANGED");
    expect(db.prepare("SELECT count(*) AS n FROM comments").get()).toEqual({ n: 1 });
    expect((await web("POST", url, "owner", { decision: "reject" })).json()).toEqual({ decision: "rejected" });
  });

  it("offers the explicit abstract first and reviews only that environment", async () => {
    const file = "sections/results.tex";
    const abstract = ["\\begin% break after command", "{abstract}", "Only this abstract.", "\\end{abstract}"].join("\n");
    fs.writeFileSync(source, [
      "% \\begin{abstract} Commented out. \\end{abstract}",
      "\\begin{verbatim}", "\\begin{abstract} Literal example. \\end{abstract}", "\\end{verbatim}",
      "\\section{Earlier}", "Unrelated lead-in.", abstract,
      "Outside the abstract.", "\\section{Methods}", "Methods prose.",
      "\\begin{abstract}", "Unfinished abstract."
    ].join("\n"));
    const options = (await web("GET", reviewUrl() + "?file=" + encodeURIComponent(file))).json<AgentReviewOptions>();
    expect(options.file?.sections).toMatchObject([
      { title: "Abstract", kind: "abstract", line: 7 }, { title: "Earlier" }, { title: "Methods" }
    ]);
    runner.mockResolvedValueOnce(JSON.stringify({ drafts: [
      { path: file, quote: "Only this abstract.", content: "State the main result." },
      { path: file, quote: "Outside the abstract.", content: "Not in this scope." }
    ] }));
    const response = await web("POST", reviewUrl(), "owner", {
      agentId: "codex", scope: { kind: "section", path: file, from: options.file!.sections[0].from, version: options.file!.version }, focus: [], note: ""
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ partial: false, omittedDrafts: 1, drafts: [{ quote: "Only this abstract.", line: 9 }] });
    const { files } = JSON.parse(runner.mock.calls[0][3].split("\n\n").at(-1)!);
    expect(files).toEqual([{ path: file, startLine: 7, text: abstract }]);
  });

  it("shares the one-shot quota with comment opinions and limits project review excerpts", async () => {
    const dir = path.dirname(source);
    fs.writeFileSync(path.join(dir, ".private.tex"), "Never send this.");
    fs.writeFileSync(path.join(dir, "config.json"), "Never send config.");
    fs.writeFileSync(path.join(dir, "big.tex"), "Large source line.\n".repeat(2500));
    let started!: () => void, finish!: (output: string) => void;
    const start = new Promise<void>(resolve => { started = resolve; });
    runner.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; started(); }));
    const request = web("POST", reviewUrl(), "owner", { agentId: "codex", scope: { kind: "project" }, focus: [], note: "" });
    await start;
    try {
      const busy = await web("POST", askUrl(), "owner", { agentId: "codex" });
      expect(busy.statusCode, busy.body).toBe(409);
      const prompt = JSON.parse(runner.mock.calls[0][3].split("\n\n").at(-1)!);
      expect(prompt.files.map((file: { path: string }) => file.path)).toEqual(["main.tex", "sections/big.tex", "sections/results.tex"]);
      expect(prompt.files.reduce((total: number, file: { text: string }) => total + file.text.length, 0)).toBeLessThanOrEqual(28_000);
    } finally {
      finish('{"drafts":[]}');
    }
    expect((await request).json()).toMatchObject({ filesReviewed: 3, partial: true, drafts: [] });
  });
});
