import { describe, expect, it } from "vitest";
import { WorkspaceSaveProgress } from "../src/client/workspace/workspaceSaveProgress";

describe("workspace save progress", () => {
  it.each(["success", "failure"])("ignores an older autosave %s after a manual save covers newer edits", (result) => {
    const progress = new WorkspaceSaveProgress();
    progress.edited();
    const autosave = progress.begin();
    progress.edited();
    const manual = progress.begin();
    expect(manual.succeed()).toBe("saved");
    if (result === "success") expect(autosave.succeed()).toBeNull();
    else expect(autosave.shouldReportFailure()).toBe(false);
    expect(progress.pending).toBe(false);
  });

  it("does not let a late manual failure overwrite an autosave of the same edits", () => {
    const progress = new WorkspaceSaveProgress();
    progress.edited();
    const manual = progress.begin();
    const autosave = progress.begin();
    expect(autosave.succeed()).toBe("saved");
    expect(manual.shouldReportFailure()).toBe(false);
    expect(progress.pending).toBe(false);
  });

  it("preserves a concurrent success even when the later request fails for the same edits", () => {
    const progress = new WorkspaceSaveProgress();
    progress.edited();
    const autosave = progress.begin();
    const manual = progress.begin();
    expect(autosave.succeed()).toBe("saved");
    expect(manual.shouldReportFailure()).toBe(false);
    // A separate explicit flush can still fail without intervening edits.
    expect(progress.begin().shouldReportFailure()).toBe(true);
  });

  it("keeps new edits pending and reports a failure that an earlier success does not cover", () => {
    const progress = new WorkspaceSaveProgress();
    progress.edited();
    const autosave = progress.begin();
    progress.edited();
    const manual = progress.begin();
    expect(autosave.succeed()).toBeNull();
    expect(progress.pending).toBe(true);
    expect(manual.shouldReportFailure()).toBe(true);
    expect(progress.begin().succeed()).toBe("saved");
    expect(progress.pending).toBe(false);
  });

  it("leaves edits made in flight dirty until a subsequent save succeeds", () => {
    const progress = new WorkspaceSaveProgress();
    progress.edited();
    const manual = progress.begin();
    progress.edited();
    expect(manual.succeed()).toBe("pending");
    expect(progress.pending).toBe(true);
    const autosave = progress.begin();
    progress.edited();
    expect(autosave.shouldReportFailure()).toBe(false);
    expect(progress.pending).toBe(true);
    expect(progress.begin().succeed()).toBe("saved");
  });

  it("reports an initial recovered draft failure even at edit sequence zero", () => {
    const progress = new WorkspaceSaveProgress();
    expect(progress.begin().shouldReportFailure()).toBe(true);
    const retry = progress.begin();
    const concurrent = progress.begin();
    expect(retry.succeed()).toBe("saved");
    expect(concurrent.shouldReportFailure()).toBe(false);
  });
});
