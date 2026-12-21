/* Derived from TeXlyre/codemirror-lang-bib (MIT). See LICENSE. */
// src/linter.ts
import { Diagnostic } from '@codemirror/lint';
import { EditorView } from '@codemirror/view';
import { Text } from '@codemirror/state';
import { syntaxTree, ensureSyntaxTree } from '@codemirror/language';
import { TreeCursor } from '@lezer/common';
import { splitAuthors, unwrapValueAtom } from './documentValues';
import { defaultBibtexMessages, type BibtexMessages } from './messages';

import {
  ignoredFields,
  validEntryTypes,
  validFieldNames,
  fieldRequirements,
  FieldRequirement
} from './schema';

export interface BibtexLinterOptions {
  checkRequiredFields?: boolean;
  checkUnknownFields?: boolean;
  checkDuplicateKeys?: boolean;
  checkFieldSyntax?: boolean;
  checkEntryTypes?: boolean;
  messages?: BibtexMessages;
}

const DEFAULTS: Required<Omit<BibtexLinterOptions, "messages">> = {
  checkRequiredFields: true,
  checkUnknownFields: true,
  checkDuplicateKeys: true,
  checkFieldSyntax: true,
  checkEntryTypes: true
};

// Keep synchronous catch-up parsing within a couple of frames; larger .bib
// files finish in CodeMirror's background parser and refresh via needsRefresh.
const PARSE_BUDGET_MS = 35;

interface KeyOccurrence {
  from: number;
  to: number;
  flagged: boolean;
}

function recordSyntaxError(
  from: number,
  to: number,
  docLength: number,
  reported: Set<number>,
  syntaxErrors: Diagnostic[],
  messages: BibtexMessages
): void {
  if (reported.has(from)) return;
  reported.add(from);
  syntaxErrors.push({
    from,
    to: Math.min(docLength, to > from ? to : from + 1),
    severity: 'error',
    message: messages.syntaxError(),
    source: 'BibTeX'
  });
}

function scanSubtreeErrors(
  cursor: TreeCursor,
  docLength: number,
  collectErrors: boolean,
  reported: Set<number>,
  syntaxErrors: Diagnostic[],
  messages: BibtexMessages
): boolean {
  let found = false;
  if (cursor.type.isError) {
    found = true;
    if (collectErrors) recordSyntaxError(cursor.from, cursor.to, docLength, reported, syntaxErrors, messages);
  }
  if (!cursor.firstChild()) return found;
  do {
    if (scanSubtreeErrors(cursor, docLength, collectErrors, reported, syntaxErrors, messages)) found = true;
  } while (cursor.nextSibling());
  cursor.parent();
  return found;
}

function reportDuplicatePersons(
  fieldName: string,
  valueFrom: number,
  valueTo: number,
  unwrappedValue: string,
  diagnostics: Diagnostic[],
  messages: BibtexMessages
): void {
  const seen = new Set<string>();
  for (const person of splitAuthors(unwrappedValue)) {
    const key = person.toLowerCase();
    if (seen.has(key)) {
      diagnostics.push({
        from: valueFrom,
        to: valueTo,
        severity: 'warning',
        message: messages.duplicatePerson(fieldName, person),
        source: 'BibTeX'
      });
    } else {
      seen.add(key);
    }
  }
}

export function bibtexLinter(options: BibtexLinterOptions = {}) {
  const { messages = defaultBibtexMessages, ...configured } = options;
  const opts: Required<Omit<BibtexLinterOptions, "messages">> = { ...DEFAULTS, ...configured };

  return (view: EditorView): Diagnostic[] => {
    const diagnostics: Diagnostic[] = [];
    const doc = view.state.doc;
    const tree = ensureSyntaxTree(view.state, doc.length, PARSE_BUDGET_MS) ?? syntaxTree(view.state);
    const treeComplete = tree.length >= doc.length;
    const collectErrors = opts.checkFieldSyntax && treeComplete;
    const seenKeys = new Map<string, KeyOccurrence>();
    const reportedErrors = new Set<number>();
    const syntaxErrors: Diagnostic[] = [];

    const cursor = tree.cursor();
    const visit = () => {
      if (cursor.name === 'Entry') {
        checkEntryCursor(cursor, doc, diagnostics, seenKeys, opts, treeComplete, collectErrors, reportedErrors, syntaxErrors, messages);
        return;
      }
      if (collectErrors && cursor.type.isError) {
        recordSyntaxError(cursor.from, cursor.to, doc.length, reportedErrors, syntaxErrors, messages);
      }
      if (cursor.firstChild()) {
        do {
          visit();
        } while (cursor.nextSibling());
        cursor.parent();
      }
    };
    visit();

    if (syntaxErrors.length > 0) {
      diagnostics.push(...syntaxErrors);
    }

    return diagnostics;
  };
}

interface CollectedField {
  name: string;
  lower: string;
  nameFrom: number;
  nameTo: number;
  valueFrom: number;
  valueTo: number;
  unwrappedValue: string;
  isEmpty: boolean;
  hasError: boolean;
}

function checkEntryCursor(
  cursor: TreeCursor,
  doc: Text,
  diagnostics: Diagnostic[],
  seenKeys: Map<string, KeyOccurrence>,
  opts: Required<Omit<BibtexLinterOptions, "messages">>,
  treeComplete: boolean,
  collectErrors: boolean,
  reportedErrors: Set<number>,
  syntaxErrors: Diagnostic[],
  messages: BibtexMessages
): void {
  const entryFrom = cursor.from;
  const entryTo = cursor.to;
  let typeFrom = -1;
  let typeTo = -1;
  let keyFrom = -1;
  let keyTo = -1;
  const fields: CollectedField[] = [];
  const presentNames = new Set<string>();

  if (cursor.firstChild()) {
    do {
      const name = cursor.name;
      if (name === 'EntryType' && typeFrom === -1) {
        typeFrom = cursor.from;
        typeTo = cursor.to;
      } else if (name === 'EntryKey' && keyFrom === -1) {
        keyFrom = cursor.from;
        keyTo = cursor.to;
      } else if (name === 'Field') {
        let fieldNameFrom = -1;
        let fieldNameTo = -1;
        let valueFrom = -1;
        let valueTo = -1;
        let hasError = false;
        if (cursor.firstChild()) {
          do {
            const childName = cursor.name;
            if (childName === 'FieldName' && fieldNameFrom === -1) {
              fieldNameFrom = cursor.from;
              fieldNameTo = cursor.to;
            } else if (childName === 'Value' && valueFrom === -1) {
              valueFrom = cursor.from;
              valueTo = cursor.to;
              if (opts.checkFieldSyntax || collectErrors) {
                hasError = scanSubtreeErrors(cursor, doc.length, collectErrors, reportedErrors, syntaxErrors, messages);
              }
            } else if (collectErrors) {
              scanSubtreeErrors(cursor, doc.length, true, reportedErrors, syntaxErrors, messages);
            }
          } while (cursor.nextSibling());
          cursor.parent();
        }
        if (fieldNameFrom !== -1) {
          const fieldName = doc.sliceString(fieldNameFrom, fieldNameTo);
          const lower = fieldName.toLowerCase();
          presentNames.add(lower);
          const hasValue = valueFrom !== -1;
          const resolvedFrom = hasValue ? valueFrom : fieldNameTo;
          const resolvedTo = hasValue ? valueTo : fieldNameTo;
          const needsValueText = hasValue && (opts.checkFieldSyntax || (opts.checkDuplicateKeys && (lower === 'author' || lower === 'editor')));
          const unwrappedValue = needsValueText ? unwrapValueAtom(doc.sliceString(resolvedFrom, resolvedTo)) : '';
          fields.push({
            name: fieldName,
            lower,
            nameFrom: fieldNameFrom,
            nameTo: fieldNameTo,
            valueFrom: resolvedFrom,
            valueTo: resolvedTo,
            unwrappedValue,
            isEmpty: !hasValue || unwrappedValue === '',
            hasError
          });
        }
      } else if (collectErrors) {
        scanSubtreeErrors(cursor, doc.length, true, reportedErrors, syntaxErrors, messages);
      }
    } while (cursor.nextSibling());
    cursor.parent();
  }

  if (typeFrom === -1) return;

  const rawType = doc.sliceString(typeFrom, typeTo);
  const entryType = rawType.replace(/^@/, '').toLowerCase();

  if (opts.checkEntryTypes && !validEntryTypes.has(entryType)) {
    diagnostics.push({
      from: typeFrom,
      to: typeTo,
      severity: 'warning',
      message: messages.unknownEntryType(entryType),
      source: 'BibTeX'
    });
  }

  if (opts.checkDuplicateKeys && keyFrom !== -1) {
    const key = doc.sliceString(keyFrom, keyTo).trim();
    if (key) {
      const existing = seenKeys.get(key);
      if (existing) {
        diagnostics.push({
          from: keyFrom,
          to: keyTo,
          severity: 'error',
          message: messages.duplicateEntryKey(key),
          source: 'BibTeX'
        });
        if (!existing.flagged) {
          diagnostics.push({
            from: existing.from,
            to: existing.to,
            severity: 'error',
            message: messages.duplicateEntryKey(key),
            source: 'BibTeX'
          });
          existing.flagged = true;
        }
      } else {
        seenKeys.set(key, { from: keyFrom, to: keyTo, flagged: false });
      }
    }
  }

  if (opts.checkRequiredFields && treeComplete) {
    const requirements = Object.hasOwn(fieldRequirements, entryType) ? fieldRequirements[entryType] : undefined;
    if (requirements) {
      const crossRefField = ['crossref', 'xref', 'xdata', 'related']
        .find(name => presentNames.has(name));
      reportMissingRequired(entryFrom, entryTo, presentNames, requirements, diagnostics, crossRefField, messages);
    }
  }

  if (opts.checkUnknownFields || opts.checkFieldSyntax || opts.checkDuplicateKeys) {
    const seenFieldNames = new Set<string>();
    for (const field of fields) {
      const lower = field.lower;

      if (ignoredFields.has(lower)) continue;

      if (opts.checkDuplicateKeys) {
        if (seenFieldNames.has(lower)) {
          diagnostics.push({
            from: field.nameFrom,
            to: field.nameTo,
            severity: 'warning',
            message: messages.duplicateField(field.name),
            source: 'BibTeX'
          });
        } else {
          seenFieldNames.add(lower);
        }

        if (lower === 'author' || lower === 'editor') {
          reportDuplicatePersons(field.name, field.valueFrom, field.valueTo, field.unwrappedValue, diagnostics, messages);
        }
      }

      if (opts.checkUnknownFields && !validFieldNames.has(lower)) {
        diagnostics.push({
          from: field.nameFrom,
          to: field.nameTo,
          severity: 'warning',
          message: messages.unknownField(field.name),
          source: 'BibTeX'
        });
      }

      if (opts.checkFieldSyntax) {
        if (field.hasError) {
          diagnostics.push({
            from: field.valueFrom,
            to: field.valueTo,
            severity: 'error',
            message: messages.invalidFieldValue(field.name),
            source: 'BibTeX'
          });
        } else if (field.isEmpty) {
          diagnostics.push({
            from: field.valueFrom,
            to: field.valueTo,
            severity: 'warning',
            message: messages.emptyFieldValue(field.name),
            source: 'BibTeX'
          });
        }
      }
    }
  }
}

function reportMissingRequired(
  entryFrom: number,
  entryTo: number,
  present: Set<string>,
  requirements: FieldRequirement,
  diagnostics: Diagnostic[],
  crossRefField: string | undefined,
  messages: BibtexMessages
): void {
  const missingErrors: string[] = [];
  const missingWarnings: string[] = [];

  for (const required of requirements.required) {
    if (!present.has(required)) missingErrors.push(required);
  }

  if (requirements.alternatives) {
    for (const alt of requirements.alternatives) {
      const fields = Array.isArray(alt) ? alt : alt.fields;
      const severity = Array.isArray(alt) ? 'error' : alt.severity;
      if (!fields.some(name => present.has(name))) {
        const label = fields.join(' or ');
        if (severity === 'warning') {
          missingWarnings.push(label);
        } else {
          missingErrors.push(label);
        }
      }
    }
  }

  if (crossRefField) {
    if (missingErrors.length > 0 || missingWarnings.length > 0) {
      const all = [...missingErrors, ...missingWarnings];
      diagnostics.push({
        from: entryFrom,
        to: entryTo,
        severity: 'info',
        message: messages.verifyInheritedFields(crossRefField, all.join(', ')),
        source: 'BibTeX'
      });
    }
    return;
  }

  if (missingErrors.length > 0) {
    diagnostics.push({
      from: entryFrom,
      to: entryTo,
      severity: 'error',
      message: messages.missingRequiredFields(missingErrors.join(', ')),
      source: 'BibTeX'
    });
  }

  if (missingWarnings.length > 0) {
    diagnostics.push({
      from: entryFrom,
      to: entryTo,
      severity: 'warning',
      message: messages.missingRecommendedFields(missingWarnings.join(', ')),
      source: 'BibTeX'
    });
  }
}
