// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, apiDownload } from "../src/client/api";
import i18n from "../src/client/i18n";
import { CompileArtifacts } from "../src/client/workspace/CompileOutput";
import type { SubmissionPackagePreview } from "../src/shared/submissionPackage";

vi.mock("../src/client/api", async (original) => ({ ...await original<typeof import("../src/client/api")>(), apiDownload: vi.fn() }));

let host: HTMLDivElement, root: Root;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(apiDownload).mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const preview = (runId: string, bblPaths = ["main.bbl"]): SubmissionPackagePreview => ({ runId, sources: ["figures/plot.pdf", "paper/main.tex"], bblPaths });
const render = (submission: SubmissionPackagePreview | null) => act(async () => {
  root.render(createElement(CompileArtifacts, { projectId: "p", mainFile: "paper/main.tex", artifacts: [], submission,
    preview: null, loading: false, onView: vi.fn() }));
});
const prepareButton = () => host.querySelector<HTMLButtonElement>(".artifact-submission-prepare")!;
const downloadButton = () => host.querySelector<HTMLButtonElement>("button.artifact-submission-download");
const downloadLink = () => host.querySelector<HTMLAnchorElement>("a.artifact-submission-download");
const bbl = () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
const visiblePaths = () => [...host.querySelectorAll(".artifact-submission-files[open] li")].map((file) => file.textContent);

it("previews the exact file list and requires separate explicit generate and download actions", async () => {
  const clickDownload = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:submission-one").mockReturnValueOnce("blob:submission-two");
  vi.mocked(apiDownload).mockResolvedValue({ blob: new Blob(["ZIP"]), filename: "paper-submission.zip" });
  await render(null);
  expect(prepareButton().disabled).toBe(true);
  expect(downloadButton()?.disabled).toBe(true);
  expect(bbl().disabled).toBe(true);
  await render(preview("one"));
  await act(async () => host.querySelector<HTMLElement>(".artifact-submission-files summary")!.click());
  expect(bbl().checked).toBe(false);
  expect(visiblePaths()).toEqual(["figures/plot.pdf", "paper/main.tex"]);
  expect(apiDownload).not.toHaveBeenCalled();
  expect(downloadLink()).toBeNull();
  await act(async () => prepareButton().click());
  expect(apiDownload).toHaveBeenLastCalledWith("/api/projects/p/compile/submission?mainFile=paper%2Fmain.tex&run=one&includeBbl=0", "application/zip", expect.anything());
  expect(downloadLink()?.getAttribute("href")).toBe("blob:submission-one");
  expect(downloadLink()?.download).toBe("paper-submission.zip");
  expect(clickDownload).not.toHaveBeenCalled();
  await act(async () => downloadLink()!.click());
  expect(clickDownload).toHaveBeenCalledOnce();
  expect(apiDownload).toHaveBeenCalledOnce();

  await act(async () => bbl().click());
  expect(visiblePaths()).toEqual(["figures/plot.pdf", "paper/main.tex", "main.bbl"]);
  expect(downloadLink()).toBeNull();
  expect(downloadButton()?.disabled).toBe(true);
  expect(revoke).toHaveBeenCalledWith("blob:submission-one");
  expect(apiDownload).toHaveBeenCalledOnce();
  await act(async () => prepareButton().click());
  expect(apiDownload).toHaveBeenLastCalledWith("/api/projects/p/compile/submission?mainFile=paper%2Fmain.tex&run=one&includeBbl=1", "application/zip", expect.anything());
  expect(downloadLink()?.getAttribute("href")).toBe("blob:submission-two");
  await render(preview("two", []));
  expect(revoke).toHaveBeenCalledWith("blob:submission-two");
  expect(bbl().checked).toBe(false);
  expect(bbl().disabled).toBe(true);
  expect(prepareButton().disabled).toBe(false);
  expect(downloadLink()).toBeNull();
});

it("aborts packaging when a new successful build replaces the selected run", async () => {
  vi.mocked(apiDownload).mockImplementation(() => new Promise(() => {}));
  await render(preview("one"));
  await act(async () => prepareButton().click());
  expect(prepareButton().disabled).toBe(true);
  const signal = vi.mocked(apiDownload).mock.calls[0][2]?.signal;
  expect(signal?.aborted).toBe(false);
  await render(preview("two"));
  expect(signal?.aborted).toBe(true);
  expect(prepareButton().disabled).toBe(false);
  expect(downloadButton()?.disabled).toBe(true);
});

it("shows a packaging error without enabling download", async () => {
  vi.mocked(apiDownload).mockRejectedValue(new ApiError("Build changed", 409, "SUBMISSION_PACKAGE_UNAVAILABLE"));
  await render(preview("one"));
  await act(async () => prepareButton().click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Build changed");
  expect(downloadButton()?.disabled).toBe(true);
  expect(prepareButton().disabled).toBe(false);
});
