import { createTestConfig } from "./helpers/testConfig";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/server/config.js";
import { resolveProjectReference } from "../src/server/projectReferences.js";
import { LatexCompletionService } from "../src/server/latexCompletion.js";
import { ProjectOutlineService } from "../src/server/projectOutline.js";
import * as documentGraph from "../src/server/latexDocumentGraph.js";

const roots: string[] = [];

describe("project reference navigation", () => {
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it("uses Windows case matching only for unique directive targets", () => {
    const names = new Set(["Chapters/Main.tex", "Chapters/Two.tex", "chapters/two.tex"]);
    const windows = documentGraph.latexPathLookup(names, "win32");
    expect(windows("chapters/main.tex")).toBe("Chapters/Main.tex");
    expect(windows("CHAPTERS/TWO.TEX")).toBeNull();
    expect(windows("Chapters/Two.tex")).toBe("Chapters/Two.tex");
    expect(documentGraph.latexPathLookup(names, "linux")("chapters/main.tex")).toBeNull();
  });

  it("uses Windows case matching across outlines, navigation and bibliography completion", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-case-"));
    roots.push(root);
    const config = referenceConfig(root);
    const dir = path.join(config.projectsDir, "paper", "source");
    fs.mkdirSync(path.join(dir, "Sections"), { recursive: true });
    fs.writeFileSync(path.join(dir, "main.tex"), String.raw`\input{sections/chapter}`);
    fs.writeFileSync(path.join(dir, "Sections", "Chapter.tex"), String.raw`\section{Result}\label{target}\bibliography{refs}`);
    fs.writeFileSync(path.join(dir, "Refs.bib"), "@book{paper, title={Paper}}");
    fs.writeFileSync(path.join(dir, "archive.tex"), String.raw`\label{target}\bibitem{paper} Archive`);
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const scope = { mainFile: "main.tex" };
      expect(await new ProjectOutlineService(config).build("paper", scope.mainFile))
        .toMatchObject([{ path: "Sections/Chapter.tex", title: "Result" }]);
      expect(await resolveProjectReference(config, "paper", "label", "target", scope)).toMatchObject({ path: "Sections/Chapter.tex" });
      expect(await resolveProjectReference(config, "paper", "citation", "paper", scope)).toMatchObject({ path: "Refs.bib" });
      expect((await new LatexCompletionService(config).build("paper", scope.mainFile)).citations)
        .toMatchObject([{ label: "paper", source: "Refs.bib" }]);
    } finally { platform.mockRestore(); }
  });

  it("prefers an in-source bibitem and otherwise resolves project bibliography and labels", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-references-"));
    roots.push(root);
    const projectId = "references-project";
    const source = path.join(root, "projects", projectId, "source");
    fs.mkdirSync(path.join(source, "chapters"), { recursive: true });
    fs.writeFileSync(path.join(source, "main.tex"), String.raw`\documentclass{article}
\begin{document}
\begin{thebibliography}{1}
\bibitem{manual2026} Manual entry.
\end{thebibliography}
\end{document}`);
    fs.writeFileSync(path.join(source, "refs.bib"), String.raw`@article{smith2025,
  author = {Smith, Ada},
  title = {A bibliography entry},
  year = {2025},
  journal = {Journal of Testing}
}
@article{manual2026,
  title = {A stale duplicate}
}`);
    fs.writeFileSync(path.join(source, "chapters", "results.tex"), String.raw`\section{Result}\label{sec:result}`);
    const config = referenceConfig(root);

    await expect(resolveProjectReference(config, projectId, "citation", "manual2026")).resolves.toMatchObject({
      path: "main.tex", line: 4, column: 1, kind: "citation", source: "bibitem"
    });
    await expect(resolveProjectReference(config, projectId, "citation", "smith2025")).resolves.toMatchObject({
      path: "refs.bib", line: 1, column: 1, kind: "citation", source: "bibtex"
    });
    await expect(resolveProjectReference(config, projectId, "label", "sec:result")).resolves.toMatchObject({
      path: "chapters/results.tex", line: 1, column: 17, kind: "label", source: "label"
    });
    await expect(resolveProjectReference(config, projectId, "citation", "missing")).resolves.toBeNull();
  });

  it("uses the selected main document's bibliography before unrelated project sources", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-references-"));
    roots.push(root);
    const projectId = "main-document-order";
    const source = path.join(root, "projects", projectId, "source");
    fs.mkdirSync(path.join(source, "chapters"), { recursive: true });
    fs.mkdirSync(path.join(source, "bibliography"), { recursive: true });
    fs.writeFileSync(path.join(source, "main.tex"), [
      "\\documentclass{article}",
      "\\input{chapters/intro}"
    ].join("\n"));
    fs.writeFileSync(path.join(source, "chapters", "intro.tex"), [
      "\\input{preamble}",
      "\\bibliography{../bibliography/references}"
    ].join("\n"));
    fs.writeFileSync(path.join(source, "preamble.tex"), "\\section{Preamble}\\label{sec:preamble}");
    fs.writeFileSync(path.join(source, "bibliography", "references.bib"), [
      "@article{shared2026,",
      "  title = {Current bibliography}",
      "}"
    ].join("\n"));
    fs.writeFileSync(path.join(source, "archive.tex"), [
      "\\begin{thebibliography}{1}",
      "\\bibitem{shared2026} Stale archive entry.",
      "\\end{thebibliography}"
    ].join("\n"));
    const config = referenceConfig(root);

    await expect(resolveProjectReference(config, projectId, "citation", "shared2026", {
      mainFile: "main.tex"
    })).resolves.toMatchObject({
      path: "bibliography/references.bib", line: 1, column: 1, kind: "citation", source: "bibtex"
    });
    await expect(resolveProjectReference(config, projectId, "label", "sec:preamble", {
      mainFile: "main.tex"
    })).resolves.toMatchObject({
      path: "preamble.tex", line: 1, column: 19, kind: "label", source: "label"
    });
  });

  it("follows explicit text inputs ahead of archive definitions without scanning unrelated text", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-references-input-"));
    roots.push(root);
    const projectId = "text-inputs";
    const source = path.join(root, "projects", projectId, "source");
    fs.mkdirSync(path.join(source, "archive"), { recursive: true });
    fs.writeFileSync(path.join(source, "main.tex"), String.raw`\input{section.txt}\input{invalid.tikz}\ref{fig:demo}`);
    fs.writeFileSync(path.join(source, "section.txt"), String.raw`\input{figure.tikz}`);
    fs.writeFileSync(path.join(source, "figure.tikz"), String.raw`\label{fig:demo}`);
    fs.writeFileSync(path.join(source, "archive", "old.tex"), String.raw`\label{fig:demo}`);
    fs.writeFileSync(path.join(source, "README.md"), String.raw`\label{unrelated}`);
    fs.writeFileSync(path.join(source, "invalid.tikz"), "\0" + String.raw`\label{invalid}`);
    const resolve = (key: string) => resolveProjectReference(referenceConfig(root), projectId, "label", key, { mainFile: "main.tex" });

    await expect(resolve("fig:demo")).resolves.toMatchObject({ path: "figure.tikz", line: 1 });
    await expect(resolve("unrelated")).resolves.toBeNull();
    await expect(resolve("invalid")).resolves.toBeNull();
  });

  it("selects the requested definition kind and full key despite earlier lookalikes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-references-hyperlinks-"));
    roots.push(root);
    const projectId = "hyperlinks";
    const source = path.join(root, "projects", projectId, "source");
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, "main.tex"), String.raw`\hypertarget{intro}{Anchor}
\label{intro}
\label{a}
\label{a,b}
\hypertarget{anchor-only}{Target}`);
    const config = referenceConfig(root);
    await expect(resolveProjectReference(config, projectId, "label", "intro")).resolves.toMatchObject({ line: 2, source: "label" });
    await expect(resolveProjectReference(config, projectId, "hypertarget", "intro")).resolves.toMatchObject({ line: 1, source: "hypertarget" });
    await expect(resolveProjectReference(config, projectId, "label", "a,b")).resolves.toMatchObject({ line: 4 });
    await expect(resolveProjectReference(config, projectId, "label", "anchor-only")).resolves.toBeNull();
  });

  it("reports a revision of the defining file that changes only when that file does", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-reference-revision-"));
    roots.push(root);
    const projectId = "revision-project";
    const source = path.join(root, "projects", projectId, "source");
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, "main.tex"), "\\documentclass{article}\n\\begin{document}\\cite{a}\\bibliography{refs}\\end{document}\n");
    const refs = path.join(source, "refs.bib");
    fs.writeFileSync(refs, "@article{a, title={One}}\n");
    const config = referenceConfig(root);
    const lookup = () => resolveProjectReference(config, projectId, "citation", "a", { mainFile: "main.tex" });

    const first = await lookup();
    expect(first).toMatchObject({ path: "refs.bib", source: "bibtex" });
    expect(first?.revision).toMatch(/^\d+:[\d.]+$/);
    expect((await lookup())?.revision).toBe(first?.revision);

    // Unrelated edits elsewhere in the project must not invalidate the .bib parse.
    fs.writeFileSync(path.join(source, "main.tex"), "% edited\n\\documentclass{article}\n\\begin{document}\\cite{a}\\bibliography{refs}\\end{document}\n");
    expect((await lookup())?.revision).toBe(first?.revision);

    fs.writeFileSync(refs, "@article{a, title={Longer title}}\n");
    const edited = await lookup();
    expect(edited?.revision).toBeTruthy();
    expect(edited?.revision).not.toBe(first?.revision);
  });

  it("skips oversized bibliographies before opening them and rejects binary contents", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-reference-limit-"));
    roots.push(root);
    const config = referenceConfig(root);
    const dir = path.join(root, "projects", "paper", "source");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "big.bib"), "@book{k,title={Huge}}");
    fs.truncateSync(path.join(dir, "big.bib"), 6 * 1024 * 1024);
    fs.writeFileSync(path.join(dir, "binary.bib"), "@book{k,title={Binary}}\0");
    const open = vi.spyOn(fs.promises, "open");
    try {
      expect(await resolveProjectReference(config, "paper", "citation", "k")).toBeNull();
      expect(open.mock.calls.map(([file]) => path.basename(String(file)))).toEqual(["binary.bib"]);
    } finally { open.mockRestore(); }
  });

  it("indexes an unchanged .bib once and re-reads it only when its revision changes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-reference-bib-index-"));
    roots.push(root);
    const projectId = "bib-index-project";
    const source = path.join(root, "projects", projectId, "source");
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, "main.tex"), "\\documentclass{article}\n\\begin{document}\\cite{a}\\bibliography{refs}\\end{document}\n");
    const refs = path.join(source, "refs.bib");
    const entries = Array.from({ length: 40 }, (_, index) => `@article{k${index},\n  title = {Entry ${index}}\n}`);
    // A duplicate later in the file must not replace the first definition.
    fs.writeFileSync(refs, [...entries, "@misc{k3, title={Duplicate}}"].join("\n\n"));
    const config = referenceConfig(root);
    const bibReads = vi.spyOn(fs.promises, "open");
    const readsOfRefs = () => bibReads.mock.calls.filter(([file]) => String(file).endsWith("refs.bib")).length;
    const lookup = (key: string) => resolveProjectReference(config, projectId, "citation", key, { mainFile: "main.tex" });

    try {
      await expect(lookup("k0")).resolves.toMatchObject({ path: "refs.bib", line: 1, column: 1, source: "bibtex" });
      await expect(lookup("k3")).resolves.toMatchObject({ line: 13, column: 1 });
      await expect(lookup("k39")).resolves.toMatchObject({ line: 157, column: 1 });
      await expect(lookup("missing")).resolves.toBeNull();
      expect(readsOfRefs()).toBe(1);

      fs.writeFileSync(refs, `% shifted\n${entries.join("\n\n")}`);
      await expect(lookup("k3")).resolves.toMatchObject({ line: 14 });
      expect(readsOfRefs()).toBe(2);

      fs.rmSync(refs);
      await expect(lookup("k3")).resolves.toBeNull();
    } finally {
      bibReads.mockRestore();
    }
  });

  it("reuses source snapshots but notices changed file metadata", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-reference-cache-"));
    roots.push(root);
    const projectId = "source-cache-project";
    const source = path.join(root, "projects", projectId, "source");
    fs.mkdirSync(source, { recursive: true });
    const mainFile = path.join(source, "main.tex");
    const original = [
      "\\documentclass{article}",
      "\\begin{document}",
      "\\begin{thebibliography}{1}",
      "\\bibitem{cached2026} Cached entry.",
      "\\end{thebibliography}",
      "\\end{document}"
    ].join("\n");
    fs.writeFileSync(mainFile, original);
    const config = referenceConfig(root);

    await expect(resolveProjectReference(config, projectId, "citation", "cached2026"))
      .resolves.toMatchObject({ path: "main.tex", line: 4, source: "bibitem" });
    fs.writeFileSync(mainFile, `% shifted\n${original}`);
    await expect(resolveProjectReference(config, projectId, "citation", "cached2026"))
      .resolves.toMatchObject({ path: "main.tex", line: 5, source: "bibitem" });
  });

  it("reuses reads and directive parsing as lookups alternate roots and preferred files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-reference-file-cache-"));
    roots.push(root);
    const projectId = "alternating-roots";
    const source = path.join(root, "projects", projectId, "source");
    fs.mkdirSync(source, { recursive: true });
    for (const name of ["one", "two"]) {
      fs.writeFileSync(path.join(source, name + ".tex"), `\\input{${name}.tikz}\n\\ref{local}`);
      fs.writeFileSync(path.join(source, name + ".tikz"), String.raw`\label{local}`);
    }
    const config = referenceConfig(root);
    const read = vi.spyOn(fs.promises, "open");
    const parse = vi.spyOn(documentGraph, "latexDocumentDirectives");
    const lookup = (main: string, preferred: string) => resolveProjectReference(config, projectId, "label", "local", {
      mainFile: main + ".tex", preferredPath: preferred + ".tex"
    });
    try {
      await expect(lookup("one", "one")).resolves.toMatchObject({ path: "one.tikz" });
      await expect(lookup("two", "two")).resolves.toMatchObject({ path: "two.tikz" });
      await expect(lookup("one", "two")).resolves.toMatchObject({ path: "one.tikz" });
      await expect(lookup("two", "one")).resolves.toMatchObject({ path: "two.tikz" });
      expect(read).toHaveBeenCalledTimes(4);
      expect(parse).toHaveBeenCalledTimes(4);

      read.mockClear(); parse.mockClear();
      fs.writeFileSync(path.join(source, "one.tikz"), "% shift location\n" + String.raw`\label{local}`);
      await expect(lookup("one", "one")).resolves.toMatchObject({ path: "one.tikz", line: 2 });
      await expect(lookup("two", "two")).resolves.toMatchObject({ path: "two.tikz", line: 1 });
      expect(read).toHaveBeenCalledTimes(1);
      expect(parse).toHaveBeenCalledTimes(1);
    } finally { read.mockRestore(); parse.mockRestore(); }
  });

  it("keeps hot files cached when several main documents exceed the project budget together", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-reference-budget-"));
    roots.push(root);
    const projectId = "large-alternating-roots";
    const source = path.join(root, "projects", projectId, "source");
    fs.mkdirSync(source, { recursive: true });
    const filler = "%" + "x".repeat(4.5 * 1024 * 1024) + "\n";
    for (const name of ["one", "two"]) {
      fs.writeFileSync(path.join(source, name + ".tex"), `\\input{${name}.tikz}`);
      fs.writeFileSync(path.join(source, name + ".tikz"), String.raw`\label{local}` + "\n" + filler);
    }
    const read = vi.spyOn(fs.promises, "open");
    const config = referenceConfig(root);
    const lookup = (main: string) => resolveProjectReference(config, projectId, "label", "local", { mainFile: main + ".tex" });
    const filenames = () => read.mock.calls.map(([filename]) => path.basename(String(filename)));
    try {
      await expect(lookup("one")).resolves.toMatchObject({ path: "one.tikz" });
      read.mockClear();
      await expect(lookup("two")).resolves.toMatchObject({ path: "two.tikz" });
      expect(filenames()).toEqual(["two.tikz"]);
      read.mockClear();
      await expect(lookup("two")).resolves.toMatchObject({ path: "two.tikz" });
      expect(filenames()).toEqual([]);
      await expect(lookup("one")).resolves.toMatchObject({ path: "one.tikz" });
      expect(filenames()).toEqual(["one.tikz"]);
      read.mockClear();
      await expect(lookup("one")).resolves.toMatchObject({ path: "one.tikz" });
      expect(filenames()).toEqual([]);
    } finally { read.mockRestore(); }
  });
});

describe("project reference source cache lifetime", () => {
  const TTL = 15_000;
  const tempRoot = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "texlite-reference-lifetime-"));
    roots.push(root);
    return root;
  };
  const writeProject = (root: string, projectId: string) => {
    const source = path.join(root, "projects", projectId, "source");
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, "main.tex"), "\\begin{thebibliography}{1}\n\\bibitem{k} Entry.\n\\end{thebibliography}\n");
  };
  // The cache is module state with its own timer, so each test gets a fresh
  // module instance created under the fake clock. Only timers and the clock
  // are faked: file reads must keep using the real event loop.
  const freshModule = async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.resetModules();
    return await import("../src/server/projectReferences.js");
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it("frees an idle project's sources when they expire and then stops its timer", async () => {
    const references = await freshModule();
    const root = tempRoot();
    writeProject(root, "idle");
    const config = referenceConfig(root);

    await references.resolveProjectReference(config, "idle", "citation", "k");
    expect(references.projectReferenceCacheStats().projects).toBe(1);
    expect(references.projectReferenceCacheStats().bytes).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(TTL - 1);
    expect(references.projectReferenceCacheStats().projects).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(references.projectReferenceCacheStats()).toEqual({ projects: 0, bytes: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-arms for the next expiry so staggered projects are each released on time", async () => {
    const references = await freshModule();
    const root = tempRoot();
    writeProject(root, "early");
    writeProject(root, "late");
    const config = referenceConfig(root);

    await references.resolveProjectReference(config, "early", "citation", "k");
    await vi.advanceTimersByTimeAsync(10_000);
    await references.resolveProjectReference(config, "late", "citation", "k");
    expect(references.projectReferenceCacheStats().projects).toBe(2);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(references.projectReferenceCacheStats().projects).toBe(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(references.projectReferenceCacheStats().projects).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(references.projectReferenceCacheStats()).toEqual({ projects: 0, bytes: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let the sweep timer keep the process alive", async () => {
    const references = await freshModule();
    const unref = vi.fn();
    const clockSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const timer = clockSetTimeout(...args);
      const original = timer.unref.bind(timer);
      timer.unref = () => { unref(); return original(); };
      return timer;
    }) as typeof setTimeout);
    const root = tempRoot();
    writeProject(root, "unref");

    await references.resolveProjectReference(referenceConfig(root), "unref", "citation", "k");
    expect(setTimeout).toHaveBeenCalledOnce();
    expect(unref).toHaveBeenCalledOnce();
  });

  it("frees a bibliography index nobody has used for five minutes", async () => {
    const references = await freshModule();
    const root = tempRoot();
    const source = path.join(root, "projects", "bib", "source");
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, "refs.bib"), "@article{a, title={One}}\n");
    const config = referenceConfig(root);

    await references.resolveProjectReference(config, "bib", "citation", "a");
    expect(references.bibliographyIndexCacheStats().files).toBe(1);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    // A hit restarts the lifetime of an index in use.
    await references.resolveProjectReference(config, "bib", "citation", "a");
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(references.bibliographyIndexCacheStats().files).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(references.bibliographyIndexCacheStats()).toEqual({ files: 0, bytes: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps byte accounting exact while evicting beyond the project limit", async () => {
    const references = await freshModule();
    const root = tempRoot();
    const config = referenceConfig(root);
    for (let index = 0; index < 18; index += 1) {
      writeProject(root, `bulk-${index}`);
      await references.resolveProjectReference(config, `bulk-${index}`, "citation", "k");
    }
    const perProject = fs.statSync(path.join(root, "projects", "bulk-0", "source", "main.tex")).size;
    expect(references.projectReferenceCacheStats()).toEqual({ projects: 16, bytes: 16 * Math.max(perProject, 64 + "citation\0k".length * 2) });

    await vi.advanceTimersByTimeAsync(TTL);
    expect(references.projectReferenceCacheStats()).toEqual({ projects: 0, bytes: 0 });
  });
});

function referenceConfig(root: string): Config {
  return createTestConfig(root, { siteName: "TexLite", defaultEngine: "pdflatex", allowedEngines: ["pdflatex", "xelatex", "lualatex"], maxUploadBytes: 50 * 1024 * 1024 });
}
