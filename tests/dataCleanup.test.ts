import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanDataDirectory, type CleanupProgress } from "../src/server/dataCleanup.js";
import { acquireDataDirectoryLock, readDataDirectoryLock } from "../src/server/instanceLock.js";
import { createTestConfig } from "./helpers/testConfig";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "texlite-clean-test-")); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function put(relative: string, content = "contents") {
  const resolved = path.join(root, relative);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, content);
  return resolved;
}

it("cleans only generated paths, counts actual removals and keeps all published runs including incomplete bundles", async () => {
  const project = `projects/${randomUUID()}`;
  const output = `${project}/output/.texlite`;
  const current = randomUUID(), incomplete = randomUUID(), retired = randomUUID();
  const keep = await Promise.all([
    put("texlite.db", "database"), put("tmp/custom.zip"), put("logs/stdout.log"), put(`${project}/source/main.tex`),
    put(`${output}/history/objects/object`), put(`${output}/collaboration.bin`), put(`${project}/.history-backup-${randomUUID()}/paper.tex`),
    put(`${output}/source-save-Ab12cd/previous`), put(`trash/${randomUUID()}-123-${randomUUID()}/source/main.tex`),
    put(`${output}/targets/${"a".repeat(24)}/latest.json`, JSON.stringify({ version: 2, runId: current })),
    put(`${output}/targets/${"b".repeat(24)}/latest.json`, JSON.stringify({ version: 2, runId: incomplete })),
    put(`${output}/runs/${current}/output/main.pdf`), put(`${output}/runs/${current}/submission-inputs.json`),
    put(`${output}/runs/${incomplete}/source/main.tex`)
  ]);
  const dispose = await Promise.all([
    put(`tmp/submission-${randomUUID()}.zip`), put(`tmp/project-${randomUUID()}-${randomUUID()}.zip`),
    put(`tmp/upload-${randomUUID()}.tmp`), put("tmp/pdf-fonts-Ab1234/source.pdf"),
    put(`tmp/template-cache/${"d".repeat(64)}.zip`), put(`${output}/cache/${"f".repeat(24)}/variant/state.json`),
    put(`${output}/runs/${retired}/output/old.pdf`)
  ]);
  const config = createTestConfig(root);
  const preview = await cleanDataDirectory(config, { dryRun: true });
  expect(preview).toMatchObject({ candidates: { files: 7, directories: 5, bytes: 56 }, removed: { files: 0, directories: 0, bytes: 0 }, issues: [] });
  await Promise.all(dispose.map((file) => fs.access(file)));
  expect(readDataDirectoryLock(root)).toBeNull();
  const progress: CleanupProgress[] = [];
  const clean = await cleanDataDirectory(config, { onProgress: (step) => progress.push(step) });
  expect(clean.removed).toEqual(preview.candidates);
  expect(clean.issues).toEqual([]);
  expect(progress[0]).toMatchObject({ completed: 0, total: 12 });
  expect(progress.at(-1)).toEqual({ completed: 12, total: 12, removed: clean.removed });
  for (const file of dispose) await expect(fs.access(file)).rejects.toMatchObject({ code: "ENOENT" });
  await Promise.all(keep.map((file) => fs.access(file)));
  expect(await fs.readFile(config.databasePath, "utf8")).toBe("database");
  expect((await cleanDataDirectory(config)).candidates.files).toBe(0);
});

it("refuses a running service's directory without stopping it or removing its lock", async () => {
  const tmp = await put(`tmp/submission-${randomUUID()}.zip`);
  await put("texlite.db");
  const config = createTestConfig(root);
  const lock = acquireDataDirectoryLock(config);
  try {
    expect((await cleanDataDirectory(config, { dryRun: true })).candidates.files).toBe(1);
    await expect(cleanDataDirectory(config)).rejects.toThrow(/already locked/);
    expect(readDataDirectoryLock(root)?.token).toBe(lock.info.token);
    await fs.access(tmp);
  } finally { lock.release(); }
});

it("skips compiler runs of an installation with an unreadable published pointer", async () => {
  const output = `projects/${randomUUID()}/output/.texlite`;
  const source = await put(`${output}/runs/${randomUUID()}/source/main.tex`);
  await put(`${output}/targets/${"c".repeat(24)}/latest.json`, "invalid manifest");
  const zip = await put(`tmp/submission-${randomUUID()}.zip`);
  await put("texlite.db");
  const report = await cleanDataDirectory(createTestConfig(root));
  expect(report.removed.files).toBe(1);
  expect(report.issues).toEqual([expect.objectContaining({ message: expect.stringContaining("all runs for this project were kept") })]);
  await fs.access(source);
  await expect(fs.access(zip)).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform === "win32")("does not follow symlinked subtrees or delete outside the data directory", async () => {
  const install = path.join(root, "install");
  const onlyCopy = await put(`elsewhere/submission-${randomUUID()}.zip`, "outside");
  const config = createTestConfig(install);
  await put("install/texlite.db");
  const link = path.join(install, "tmp");
  await fs.symlink(path.dirname(onlyCopy), link, "dir");
  const report = await cleanDataDirectory(config);
  expect(report.removed.files).toBe(0);
  expect(report.issues).toEqual([expect.objectContaining({ path: "tmp" })]);
  expect(await fs.readFile(onlyCopy, "utf8")).toBe("outside");
  expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
});

it("returns empty for a missing data directory and refuses suspicious lookalikes", async () => {
  const absent = path.join(root, "missing");
  expect((await cleanDataDirectory(createTestConfig(absent))).removed.files).toBe(0);
  await expect(fs.access(absent)).rejects.toMatchObject({ code: "ENOENT" });
  const zip = await put(`tmp/submission-${randomUUID()}.zip`);
  await expect(cleanDataDirectory(createTestConfig(root))).rejects.toThrow(/texlite\.db is missing/);
  await fs.access(zip);
  expect(readDataDirectoryLock(root)).toBeNull();
});
