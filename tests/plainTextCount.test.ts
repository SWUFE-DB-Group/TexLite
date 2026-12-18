import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import i18n from "../src/client/i18n";
import { WordCountDialog } from "../src/client/workspace/WordCountDialog";
import { countPlainText, usesPlainTextCount } from "../src/client/workspace/plainTextCount";

vi.mock("../src/client/Dialog", () => ({
  Modal: ({ children }: { children: ReactNode }) => createElement("section", null, children)
}));

describe("plain text word count", () => {
  it.each([
    ["", 0, 0],
    ["   \n\t ", 0, 6],
    ["a\r\nb", 2, 3],
    ["Two words", 2, 9],
    ["# Title\n\n- **bold** item -- done", 4, 32],
    ["See https://example.com/a?b=1 now", 3, 33],
    ["don't stop", 2, 10],
    ["A + B = C, where x <= y and a => b.", 13, 35],
    ["95.2% — outperforming baselines", 4, 31],
    ["$$\nx + y = z\n$$", 7, 15],
    ["+ First point\n+ Second point", 6, 28],
    ["See Table 1 & Fig. 2", 6, 20],
    ["| col1 | col2 |\n| --- | :---: |", 2, 31],
    ["> quote\n---\n***\n~~~\n```", 1, 23],
    ["中文，统计。", 4, 6],
    ["使用 Harper 检查", 5, 12],
    ["かなカナ", 4, 4],
    ["한국어 문장", 2, 6],
    ["𠮷野 ok", 3, 5]
  ])("counts %j", (text, words, characters) => {
    expect(countPlainText(text)).toEqual({ words, characters });
  });

  it("matches HotCRP's count_words regex on non-CJK Markdown and plain text", () => {
    const hotcrpCount = (text: string) => {
      const re = /[^-\s.,;:<>!?*_~`#|]\S*/g;
      let count = 0;
      while (re.exec(text) !== null) count += 1;
      return count;
    };
    const samples = [
      "",
      "   \n\t ",
      "## Response to Reviewer #1\n\n**Q1:** Why not use `foo/bar`?\n\n**A1:** See Table 1 & Fig. 2 (Sec. 3.1).",
      "a = b + c / d >= 0 && x != y => z",
      "Our method (Method-A) achieves 95.2% — outperforming baselines by +3.4%.",
      "```python\nx = 1 + 2\n```\n\n- bullet\n* bullet\n+ plus bullet",
      "--- ... ;;; ::: <<< >>> !!! ??? *** ___ ~~~ ``` ### |||",
      "\"quoted\" () [] {} $x$ $$ \\alpha -> => <= >= ✅"
    ];
    for (const sample of samples) {
      expect(countPlainText(sample).words).toBe(hotcrpCount(sample));
    }
  });

  it("applies only to Markdown and plain text files", () => {
    for (const path of ["main.tex", "pkg.sty", "doc.cls", "refs.bib", "data.json", "Makefile", "md", "notes.txt.bak"]) expect(usesPlainTextCount(path)).toBe(false);
    for (const path of ["README.md", "docs/A.MD", "notes.txt"]) expect(usesPlainTextCount(path)).toBe(true);
    expect(usesPlainTextCount("")).toBe(false);
  });

  it("shows browser totals with submission-system links and without TeXcount breakdown", async () => {
    await i18n.changeLanguage("en");
    const html = renderToStaticMarkup(createElement(WordCountDialog, {
      open: true, mode: "full", path: "README.md", busy: false, error: "", result: null,
      plainResult: { words: 1234, characters: 5678 }, onOpenChange: () => {}
    }));
    expect(html).toContain("1,234");
    expect(html).toContain("5,678");
    expect(html).toContain('<small class="word-count-total-footer"><a href="https://hotcrp.com/" target="_blank" rel="noopener noreferrer">HotCRP</a></small>');
    expect(html).toContain('<small class="word-count-total-footer"><a href="https://openreview.net/" target="_blank" rel="noopener noreferrer">OpenReview</a> · <a href="https://cmt3.research.microsoft.com/" target="_blank" rel="noopener noreferrer">CMT</a></small>');
    expect(html).toContain("Counted in your browser");
    expect(html).not.toContain("TeXcount");
    expect(html).not.toContain("word-count-breakdown");
  });
});
