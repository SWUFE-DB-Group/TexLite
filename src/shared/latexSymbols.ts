import type { LatexCompletionIndex, LatexCompletionItem, LatexCompletionKind } from "./latexCompletion.js";
import { commandSnippet, forEachXparseCommand, newCommandArguments } from "./latexCommandSnippets.js";
import { maskLatexComments, maskLatexLiteralContent } from "./latexLiterals.js";
import { findLatexSourceReferenceDefinitions } from "./latexReferences.js";

const newCommandNames = new Set(["newcommand", "renewcommand", "providecommand", "DeclareRobustCommand"]);
const defCommandNames = new Set(["def", "gdef", "edef", "xdef"]);
const environmentCommandNames = new Set([
  "newenvironment",
  "renewenvironment",
  "NewDocumentEnvironment",
  "RenewDocumentEnvironment",
  "DeclareDocumentEnvironment"
]);
const theoremCommandNames = new Set(["newtheorem", "declaretheorem"]);
const fileCommandNames = new Set(["input", "include", "subfile", "import"]);
const packageCommandNames = new Set(["usepackage", "RequirePackage", "documentclass"]);
const expl3CommandPattern = /^cs_(?:new|set|gset|provide|generate)(?:_protected)?:[A-Za-z]+$/;

function isWhitespaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13) || (code >= 128 && /\s/.test(String.fromCharCode(code)));
}

function skipSpaces(source: string, position: number): number {
  let cursor = position;
  while (cursor < source.length && isWhitespaceCode(source.charCodeAt(cursor))) cursor += 1;
  return cursor;
}

function isCommandNameStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 64;
}

function isCommandNameChar(code: number): boolean {
  return isCommandNameStart(code) || (code >= 48 && code <= 57) || code === 58 || code === 95;
}

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isEnvNameChar(code: number): boolean {
  // Match the editor grammar's EnvName alphabet, including package-defined
  // names such as proof.custom or expl3-style names with a colon.
  return isCommandNameChar(code) || code === 42 || code === 46 || code === 43 || code === 45;
}

function readTargetCommandName(source: string, slashPosition: number): { name: string; end: number } | null {
  if (source.charCodeAt(slashPosition) !== 92 /* \ */) return null;
  const start = slashPosition + 1;
  if (start >= source.length || !isCommandNameStart(source.charCodeAt(start))) return null;
  let end = start + 1;
  while (end < source.length && isCommandNameChar(source.charCodeAt(end))) end += 1;
  return { name: source.slice(start, end), end };
}

function readEnvironmentName(source: string, cmdEnd: number): { name: string; end: number } | null {
  let pos = skipSpaces(source, cmdEnd);
  if (source.charCodeAt(pos) === 42 /* * */) pos = skipSpaces(source, pos + 1);
  if (source.charCodeAt(pos) !== 123 /* { */) return null;
  const nameStart = skipSpaces(source, pos + 1);
  let nameEnd = nameStart;
  while (nameEnd < source.length && isEnvNameChar(source.charCodeAt(nameEnd))) nameEnd += 1;
  if (nameEnd === nameStart) return null;
  const afterName = skipSpaces(source, nameEnd);
  if (source.charCodeAt(afterName) !== 125 /* } */) return null;
  return { name: source.slice(nameStart, nameEnd), end: afterName + 1 };
}

/**
 * Extract source-derived completion symbols without I/O, editor state, caches,
 * built-ins, or project scope. Items have no source attribution: callers add
 * a file path or the current-file marker. Citations here are local bibitems;
 * the server separately indexes BibTeX databases and selects their root scope.
 * This is lexical extraction, not TeX macro expansion.
 */
export function extractLatexSymbols(original: string): LatexCompletionIndex {
  const symbols = {
    commands: new Map<string, LatexCompletionItem>(),
    environments: new Map<string, LatexCompletionItem>(),
    labels: new Map<string, LatexCompletionItem>(),
    hypertargets: new Map<string, LatexCompletionItem>(),
    citations: new Map<string, LatexCompletionItem>(),
    packages: new Map<string, LatexCompletionItem>(),
    classes: new Map<string, LatexCompletionItem>(),
    files: new Map<string, LatexCompletionItem>()
  };
  const add = (group: keyof LatexCompletionIndex, label: string, detail: string, kind: LatexCompletionKind, apply?: string) => {
    if (label && !symbols[group].has(label)) {
      symbols[group].set(label, { label, detail, kind, ...(apply ? { apply } : {}) });
    }
  };
  // Preserve declaration-kind precedence (newcommand > xparse > def > math
  // operator > paired delimiter > expl3, and newenvironment > newtheorem)
  // while scanning the masked source in one linear pass without regex
  // backtracking over long masked-comment runs.
  const commandBuckets: Array<Map<string, LatexCompletionItem> | null> = [null, null, null, null, null, null];
  const environmentBuckets: Array<Map<string, LatexCompletionItem> | null> = [null, null];
  const addCommandBucket = (bucketIndex: number, name: string, detail: string, apply?: string) => {
    const label = `\\${name}`;
    let bucket = commandBuckets[bucketIndex];
    if (!bucket) {
      bucket = new Map();
      commandBuckets[bucketIndex] = bucket;
    }
    if (!bucket.has(label)) bucket.set(label, { label, detail, kind: "function", ...(apply ? { apply } : {}) });
  };
  const addEnvironmentBucket = (bucketIndex: number, name: string, detail: string) => {
    let bucket = environmentBuckets[bucketIndex];
    if (!bucket) {
      bucket = new Map();
      environmentBuckets[bucketIndex] = bucket;
    }
    if (!bucket.has(name)) bucket.set(name, { label: name, detail, kind: "keyword" });
  };
  const commandDetail = (count: number) => `Project command (${count} argument${count === 1 ? "" : "s"})`;
  const content = maskLatexComments(maskLatexLiteralContent(original));

  // Package options can jump ahead of intervening file declarations. Keep
  // the known empty suffix even when an earlier lookup succeeds.
  let noCloseBraceFrom = content.length;
  const findNextCloseBrace = (from: number): number => {
    if (from >= noCloseBraceFrom) return -1;
    const close = content.indexOf("}", from);
    if (close < 0) noCloseBraceFrom = from;
    return close;
  };

  let lastCloseBracketFrom = -1;
  let lastCloseBracketPos = -2;
  let lastAfterCloseBracket = -1;
  const findNextCloseBracket = (from: number): number => {
    if (lastCloseBracketPos === -1 && from >= lastCloseBracketFrom) return -1;
    if (lastCloseBracketPos >= from && from >= lastCloseBracketFrom) return lastCloseBracketPos;
    lastCloseBracketFrom = from;
    lastCloseBracketPos = content.indexOf("]", from);
    lastAfterCloseBracket = lastCloseBracketPos >= 0 ? skipSpaces(content, lastCloseBracketPos + 1) : -1;
    return lastCloseBracketPos;
  };
  const skipSpacesAfterBracket = (closeBracket: number): number => (
    closeBracket === lastCloseBracketPos ? lastAfterCloseBracket : skipSpaces(content, closeBracket + 1)
  );

  let newCommandConsumedUntil = 0;
  let defConsumedUntil = 0;
  let mathOpConsumedUntil = 0;
  let pairedDelimConsumedUntil = 0;
  let expl3ConsumedUntil = 0;
  let envConsumedUntil = 0;
  let theoremConsumedUntil = 0;
  let fileRuleConsumedUntil = 0;
  let packageRuleConsumedUntil = 0;
  let hasDocumentCommand = false;

  for (let cursor = content.indexOf("\\"); cursor >= 0 && cursor < content.length; cursor = content.indexOf("\\", cursor)) {
    if (cursor + 1 >= content.length) break;
    const nextCode = content.charCodeAt(cursor + 1);
    if (nextCode === 92 /* \ */) {
      cursor += 2;
      continue;
    }
    if (!isCommandNameStart(nextCode)) {
      cursor += 1;
      continue;
    }
    let cmdEnd = cursor + 2;
    while (cmdEnd < content.length && isCommandNameChar(content.charCodeAt(cmdEnd))) cmdEnd += 1;
    const cmdName = content.slice(cursor + 1, cmdEnd);

    if (newCommandNames.has(cmdName) && cursor >= newCommandConsumedUntil) {
      let pos = skipSpaces(content, cmdEnd);
      if (content.charCodeAt(pos) === 42 /* * */) pos = skipSpaces(content, pos + 1);
      if (content.charCodeAt(pos) === 123 /* { */) pos = skipSpaces(content, pos + 1);
      const target = readTargetCommandName(content, pos);
      if (target) {
        pos = skipSpaces(content, target.end);
        let matchEnd = target.end;
        if (content.charCodeAt(pos) === 125 /* } */) {
          matchEnd = pos + 1;
          pos = skipSpaces(content, matchEnd);
        }
        let argCount = 0;
        let hasDefault = false;
        if (content.charCodeAt(pos) === 91 /* [ */) {
          let digitEnd = pos + 1;
          while (digitEnd < content.length && isDigitCode(content.charCodeAt(digitEnd))) digitEnd += 1;
          if (digitEnd > pos + 1 && content.charCodeAt(digitEnd) === 93 /* ] */) {
            argCount = Number.parseInt(content.slice(pos + 1, digitEnd), 10);
            matchEnd = digitEnd + 1;
            const optPos = skipSpaces(content, matchEnd);
            if (content.charCodeAt(optPos) === 91 /* [ */) {
              const closeBracket = findNextCloseBracket(optPos + 1);
              if (closeBracket >= 0) {
                hasDefault = true;
                matchEnd = closeBracket + 1;
              }
            }
          } else {
            const closeBracket = findNextCloseBracket(pos + 1);
            if (closeBracket >= 0) matchEnd = closeBracket + 1;
          }
        }
        newCommandConsumedUntil = matchEnd;
        const arguments_ = newCommandArguments(argCount, hasDefault);
        const detail = arguments_.length === argCount ? commandDetail(argCount) : "Project command";
        addCommandBucket(0, target.name, detail, commandSnippet(`\\${target.name}`, arguments_));
      }
    } else if (cmdName.endsWith("DocumentCommand")) {
      hasDocumentCommand = true;
    } else if (defCommandNames.has(cmdName) && cursor >= defConsumedUntil) {
      const target = readTargetCommandName(content, skipSpaces(content, cmdEnd));
      if (target) {
        let count = 0;
        let pos = target.end;
        while (pos < content.length) {
          const hashPos = skipSpaces(content, pos);
          if (content.charCodeAt(hashPos) !== 35 /* # */) break;
          let digitEnd = hashPos + 1;
          while (digitEnd < content.length && isDigitCode(content.charCodeAt(digitEnd))) digitEnd += 1;
          if (digitEnd === hashPos + 1) break;
          count += 1;
          pos = digitEnd;
        }
        defConsumedUntil = pos;
        addCommandBucket(2, target.name, "Project macro", commandSnippet(`\\${target.name}`, newCommandArguments(count, false)));
      }
    } else if (cmdName === "DeclareMathOperator" && cursor >= mathOpConsumedUntil) {
      let pos = skipSpaces(content, cmdEnd);
      if (content.charCodeAt(pos) === 42 /* * */) pos = skipSpaces(content, pos + 1);
      if (content.charCodeAt(pos) === 123 /* { */) pos += 1;
      const target = readTargetCommandName(content, pos);
      if (target) {
        mathOpConsumedUntil = target.end;
        addCommandBucket(3, target.name, "Project math operator");
      }
    } else if (cmdName === "DeclarePairedDelimiter" && cursor >= pairedDelimConsumedUntil) {
      let pos = skipSpaces(content, cmdEnd);
      if (content.charCodeAt(pos) === 123 /* { */) pos += 1;
      const target = readTargetCommandName(content, pos);
      if (target) {
        pairedDelimConsumedUntil = target.end;
        addCommandBucket(4, target.name, "Project math delimiter");
      }
    } else if (cmdName.startsWith("cs_") && cursor >= expl3ConsumedUntil && expl3CommandPattern.test(cmdName)) {
      const pos = skipSpaces(content, cmdEnd);
      if (pos > cmdEnd) {
        const target = readTargetCommandName(content, pos);
        if (target) {
          expl3ConsumedUntil = target.end;
          addCommandBucket(5, target.name, "Expl3 project command");
        }
      }
    } else if (environmentCommandNames.has(cmdName) && cursor >= envConsumedUntil) {
      const env = readEnvironmentName(content, cmdEnd);
      if (env) {
        envConsumedUntil = env.end;
        addEnvironmentBucket(0, env.name, "Project environment");
      }
    } else if (theoremCommandNames.has(cmdName) && cursor >= theoremConsumedUntil) {
      const env = readEnvironmentName(content, cmdEnd);
      if (env) {
        theoremConsumedUntil = env.end;
        addEnvironmentBucket(1, env.name, "Theorem environment");
      }
    } else if (fileCommandNames.has(cmdName) && cursor >= fileRuleConsumedUntil) {
      const afterSpaces = skipSpaces(content, cmdEnd);
      let matchedBraced = false;
      if (content.charCodeAt(afterSpaces) === 123 /* { */) {
        const close = findNextCloseBrace(afterSpaces + 1);
        if (close > afterSpaces + 1) {
          add("files", content.slice(afterSpaces + 1, close).trim(), "Project file", "text");
          fileRuleConsumedUntil = close + 1;
          matchedBraced = true;
        }
      }
      if (!matchedBraced && afterSpaces > cmdEnd && afterSpaces < content.length) {
        let end = afterSpaces;
        while (end < content.length) {
          const ch = content.charCodeAt(end);
          if (isWhitespaceCode(ch) || ch === 37 /* % */) break;
          end += 1;
        }
        if (end > afterSpaces) {
          add("files", content.slice(afterSpaces, end).trim(), "Project file", "text");
          fileRuleConsumedUntil = end;
        }
      }
    } else if (packageCommandNames.has(cmdName) && cursor >= packageRuleConsumedUntil) {
      let pos = skipSpaces(content, cmdEnd);
      let valid = true;
      if (content.charCodeAt(pos) === 91 /* [ */) {
        const closeBracket = findNextCloseBracket(pos + 1);
        if (closeBracket < 0) valid = false;
        else pos = skipSpacesAfterBracket(closeBracket);
      }
      if (valid && content.charCodeAt(pos) === 123 /* { */) {
        const closeBrace = findNextCloseBrace(pos + 1);
        if (closeBrace > pos + 1) {
          packageRuleConsumedUntil = closeBrace + 1;
          const isClass = cmdName === "documentclass";
          for (const rawName of content.slice(pos + 1, closeBrace).split(",")) {
            const name = rawName.trim();
            if (name) {
              add(isClass ? "classes" : "packages", name, isClass ? "Document class" : "Package", isClass ? "class" : "text");
            }
          }
        }
      }
    }

    cursor = cmdEnd;
  }

  if (hasDocumentCommand) {
    forEachXparseCommand(content, (name, arguments_) => {
      addCommandBucket(
        1,
        name,
        arguments_ ? commandDetail(arguments_.length) : "Project command",
        arguments_ ? commandSnippet(`\\${name}`, arguments_) : undefined
      );
    });
  }

  for (const bucket of commandBuckets) {
    if (!bucket) continue;
    for (const [label, item] of bucket) {
      if (!symbols.commands.has(label)) symbols.commands.set(label, item);
    }
  }
  for (const bucket of environmentBuckets) {
    if (!bucket) continue;
    for (const [label, item] of bucket) {
      if (!symbols.environments.has(label)) symbols.environments.set(label, item);
    }
  }

  for (const { source, key } of findLatexSourceReferenceDefinitions(original)) {
    if (source === "label") add("labels", key, "Label", "constant");
    else if (source === "hypertarget") add("hypertargets", key, "Named anchor", "constant");
    else if (source === "bibitem") add("citations", key, "Bibliography key", "constant");
  }

  return {
    commands: [...symbols.commands.values()], environments: [...symbols.environments.values()],
    labels: [...symbols.labels.values()], hypertargets: [...symbols.hypertargets.values()], citations: [...symbols.citations.values()],
    packages: [...symbols.packages.values()], classes: [...symbols.classes.values()], files: [...symbols.files.values()]
  };
}
