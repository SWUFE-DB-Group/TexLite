// @vitest-environment happy-dom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import * as Y from "yjs";
import { expect, it, vi } from "vitest";
import i18n from "../src/client/i18n";
import type { CitationLibraryEntry } from "../src/client/types";
import { useWorkspaceCitationImport } from "../src/client/workspace/useWorkspaceCitationImport";

it("imports only into the current editable bibliography, including across an asynchronous editor switch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const doc = new Y.Doc();
  const text = doc.getText("refs.bib");
  const collaboration = { getText: vi.fn((path: string) => doc.getText(path)), applyTextEdits: vi.fn() };
  const entry: CitationLibraryEntry = {
    id: "entry", ownerId: "owner", ownerUsername: null, ownerDisplayName: null, citationKey: "paper", entryType: "misc",
    bibtex: "@misc{paper, title={Paper}}", notes: "", title: null, authors: null, year: null, venue: null, revision: 1,
    tags: [], collectionIds: [], createdAt: "", updatedAt: ""
  };
  let citation!: ReturnType<typeof useWorkspaceCitationImport>;
  function Harness({ drawioPath }: { drawioPath: string | null }) {
    citation = useWorkspaceCitationImport({
      activeFile: "refs.bib", loadedFile: "refs.bib", drawioPath, showEditor: true, canWrite: true, collaboration,
      maxBytes: 1024, getOffset: () => text.length, setNotice: () => {}, setError: () => {}, t: i18n.t
    });
    return null;
  }
  const render = (drawioPath: string | null) => root.render(createElement(Harness, { drawioPath }));
  try {
    await act(async () => render("figure.drawio"));
    expect(citation.available).toBe(false);
    expect(await citation.insert(entry)).toBe(false);
    expect(collaboration.getText).not.toHaveBeenCalled();

    await act(async () => render(null));
    expect(citation.available).toBe(true);
    const stale = citation.insert;
    let pending!: Promise<boolean>;
    await act(async () => {
      pending = stale(entry);
      flushSync(() => render("figure.drawio"));
    });
    expect(await pending).toBe(false);
    expect(collaboration.applyTextEdits).not.toHaveBeenCalled();

    await act(async () => render(null));
    expect(await stale(entry)).toBe(false);
    expect(await citation.insert(entry)).toBe(true);
    expect(collaboration.applyTextEdits).toHaveBeenCalledExactlyOnceWith("refs.bib", [{ from: 0, to: 0, replacement: entry.bibtex }]);
  } finally {
    await act(async () => root.unmount());
    doc.destroy();
    vi.unstubAllGlobals();
  }
});
