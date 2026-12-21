// Derived from Overleaf lezer-latex (AGPL-3.0). See THIRD_PARTY_NOTICES.md.
/* Hand-written tokenizer for LaTeX. */

import { ExternalTokenizer, ContextTracker } from '@lezer/lr'

import {
  LiteralArgContent,
  SpaceDelimitedLiteralArgContent,
  VerbContent,
  VerbatimContent,
  LstInlineContent,
  Begin,
  End,
  KnownEnvironment,
  Csname,
  TrailingWhitespaceOnly,
  TrailingContent,
  RefCtrlSeq,
  RefStarrableCtrlSeq,
  CiteCtrlSeq,
  CiteStarrableCtrlSeq,
  LabelCtrlSeq,
  MathTextCtrlSeq,
  HboxCtrlSeq,
  TitleCtrlSeq,
  AuthorCtrlSeq,
  AffilCtrlSeq,
  AffiliationCtrlSeq,
  DateCtrlSeq,
  DocumentClassCtrlSeq,
  UsePackageCtrlSeq,
  HrefCtrlSeq,
  UrlCtrlSeq,
  PathUrlCtrlSeq,
  VerbCtrlSeq,
  LstInlineCtrlSeq,
  MintInlineCtrlSeq,
  IncludeGraphicsCtrlSeq,
  IncludeSvgCtrlSeq,
  CaptionCtrlSeq,
  DefCtrlSeq,
  LetCtrlSeq,
  LeftCtrlSeq,
  RightCtrlSeq,
  NewCommandCtrlSeq,
  RenewCommandCtrlSeq,
  NewEnvironmentCtrlSeq,
  RenewEnvironmentCtrlSeq,
  DocumentEnvName,
  TabularEnvName,
  EquationEnvName,
  EquationArrayEnvName,
  VerbatimEnvName,
  TikzPictureEnvName,
  FigureEnvName,
  OpenParenCtrlSym,
  CloseParenCtrlSym,
  OpenBracketCtrlSym,
  CloseBracketCtrlSym,
  LineBreakCtrlSym,
  // Sectioning commands
  BookCtrlSeq,
  PartCtrlSeq,
  ChapterCtrlSeq,
  SectionCtrlSeq,
  SubSectionCtrlSeq,
  SubSubSectionCtrlSeq,
  ParagraphCtrlSeq,
  SubParagraphCtrlSeq,
  InputCtrlSeq,
  IncludeCtrlSeq,
  SubfileCtrlSeq,
  ItemCtrlSeq,
  NewTheoremCtrlSeq,
  TheoremStyleCtrlSeq,
  BibliographyCtrlSeq,
  BibliographyStyleCtrlSeq,
  CenteringCtrlSeq,
  ListEnvName,
  MaketitleCtrlSeq,
  TextColorCtrlSeq,
  ColorBoxCtrlSeq,
  HLineCtrlSeq,
  TopRuleCtrlSeq,
  MidRuleCtrlSeq,
  BottomRuleCtrlSeq,
  TableEnvName,
  MultiColumnCtrlSeq,
  ParBoxCtrlSeq,
  // Marker for end of argument lists
  endOfArguments,
  hasMoreArguments,
  hasMoreArgumentsOrOptionals,
  endOfArgumentsAndOptionals,
  TextBoldCtrlSeq,
  TextItalicCtrlSeq,
  TextSmallCapsCtrlSeq,
  TextTeletypeCtrlSeq,
  TextMediumCtrlSeq,
  TextSansSerifCtrlSeq,
  TextSuperscriptCtrlSeq,
  TextSubscriptCtrlSeq,
  TextStrikeOutCtrlSeq,
  EmphasisCtrlSeq,
  UnderlineCtrlSeq,
  SetLengthCtrlSeq,
  FootnoteCtrlSeq,
  EndnoteCtrlSeq,
} from './latex.terms.mjs'

const MAX_ARGUMENT_LOOKAHEAD = 100

function nameChar(ch) {
  // Match the environment names accepted by TexLite's source scanner.
  return (
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    (ch >= 48 && ch <= 57) ||
    ch === 42 ||
    ch === 43 ||
    ch === 64 || ch === 95 || ch === 58 || ch === 46 || ch === 45
  )
}

// match [a-zA-Z]
function alphaChar(ch) {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)
}

function envNameAfter(input, offset) {
  // Do not retain a parser input (and its whole source document) globally.
  offset = skipEnvironmentTrivia(input, offset)
  if (input.peek(offset) !== '{'.charCodeAt(0)) return
  offset++
  offset = skipEnvironmentTrivia(input, offset)
  let name = ''
  for (;;) {
    const next = input.peek(offset)
    if (!nameChar(next)) break
    name += String.fromCharCode(next)
    offset++
  }
  return name || null
}

function skipEnvironmentTrivia(input, offset) {
  for (;;) {
    const ch = input.peek(offset)
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      offset++
    } else if (ch === 37) {
      while (input.peek(offset) !== -1 && input.peek(offset) !== 10) offset++
    } else {
      return offset
    }
  }
}

function ElementContext(name, parent) {
  this.name = name
  this.parent = parent
  this.hash = parent ? parent.hash : 0
  for (let i = 0; i < name.length; i++)
    this.hash +=
      (this.hash << 4) + name.charCodeAt(i) + (name.charCodeAt(i) << 8)
}

export const elementContext = new ContextTracker({
  start: null,
  shift(context, term, stack, input) {
    return term === Begin
      ? new ElementContext(envNameAfter(input, '\\begin'.length) || '', context)
      : context
  },
  reduce(context, term) {
    return term === KnownEnvironment && context ? context.parent : context
  },
  reuse(context, node, _stack, input) {
    const type = node.type.id
    return type === Begin
      ? new ElementContext(envNameAfter(input, 0) || '', context)
      : context
  },
  hash(context) {
    return context ? context.hash : 0
  },
  strict: false,
})

// tokenizer for \verb|...| commands
export const verbTokenizer = new ExternalTokenizer(
  input => {
    if (input.next === '*'.charCodeAt(0)) input.advance()
    const delimiter = input.next
    if (delimiter === -1) return // hit end of file
    if (/\s|\*/.test(String.fromCharCode(delimiter))) return // invalid delimiter
    input.advance()
    for (;;) {
      const next = input.next
      if (next === -1 || next === CHAR_NEWLINE) break
      input.advance()
      if (next === delimiter) break
    }
    return input.acceptToken(VerbContent)
  },
  { contextual: false }
)

// tokenizer for \lstinline|...| commands
export const lstinlineTokenizer = new ExternalTokenizer(
  input => {
    let delimiter = input.next
    if (delimiter === -1) return // hit end of file
    // Let the grammar consume the star and optional settings before raw
    // content. Otherwise '[' becomes a delimiter and eats the rest of a line.
    if (delimiter === 42 || delimiter === CHAR_OPEN_BRACKET) return
    if (/\s/.test(String.fromCharCode(delimiter))) {
      return // invalid delimiter
    }
    const braced = delimiter === CHAR_OPEN_BRACE
    let depth = 1
    if (braced) {
      delimiter = CHAR_CLOSE_BRACE
    }
    input.advance()
    for (;;) {
      const next = input.next
      if (next === -1 || next === CHAR_NEWLINE) break
      input.advance()
      if (braced && next === CHAR_BACKSLASH) {
        if (input.next !== -1 && input.next !== CHAR_NEWLINE) input.advance()
        continue
      }
      if (braced && next === CHAR_OPEN_BRACE) depth++
      if (next === delimiter && (!braced || --depth === 0)) break
    }
    return input.acceptToken(LstInlineContent)
  },
  { contextual: false }
)

const matchForward = (input, expected, offset = 0) => {
  for (let i = 0; i < expected.length; i++) {
    if (String.fromCharCode(input.peek(offset + i)) !== expected[i]) {
      return false
    }
  }
  return true
}

// tokenizer for \begin{verbatim}...\end{verbatim} environments
export const verbatimTokenizer = new ExternalTokenizer(
  (input, stack) => {
    const name = stack.context?.name
    if (!name) return
    // minted's terminator is a line marker, not a substring of a code line.
    // Keep this in sync with literalEndRequiresOwnLine in latexLiterals.ts.
    const ownLine = name === 'minted' || name === 'minted*'
    let leading = false
    for (let offset = 0; ; offset++) {
      const next = input.peek(offset)
      if (next === -1 || ((!ownLine || leading) && matchesEnvironmentEnd(input, offset, name, ownLine))) {
        return input.acceptToken(VerbatimContent, offset)
      }
      if (next === CHAR_NEWLINE) leading = true
      else if (next !== 32 && next !== 9 && next !== 13) leading = false
    }
  },
  { contextual: false }
)

function matchesEnvironmentEnd(input, offset, name, ownLine = false) {
  if (!matchForward(input, '\\end', offset)) return false
  offset += 4
  while (input.peek(offset) === 32 || input.peek(offset) === 9 || input.peek(offset) === 10) offset++
  if (input.peek(offset++) !== CHAR_OPEN_BRACE) return false
  while (input.peek(offset) === 32 || input.peek(offset) === 9 || input.peek(offset) === 10) offset++
  if (!matchForward(input, name, offset)) return false
  offset += name.length
  while (input.peek(offset) === 32 || input.peek(offset) === 9 || input.peek(offset) === 10) offset++
  if (input.peek(offset++) !== CHAR_CLOSE_BRACE) return false
  if (!ownLine) return true
  while (input.peek(offset) === 32 || input.peek(offset) === 9 || input.peek(offset) === 13) offset++
  return input.peek(offset) === CHAR_NEWLINE || input.peek(offset) === -1
}

// tokenizer for \href{...} and similar commands
export const literalArgTokenizer = new ExternalTokenizer(
  input => {
    for (let offset = 0; ; offset++) {
      const next = input.peek(offset)
      if (next === -1 || next === CHAR_CLOSE_BRACE) {
        return input.acceptToken(LiteralArgContent, offset)
      }
    }
  },
  { contextual: false }
)

// tokenizer for literal content delimited by whitespace, such as in `\input foo.tex`
export const spaceDelimitedLiteralArgTokenizer = new ExternalTokenizer(
  input => {
    for (let offset = 0; ; offset++) {
      const next = input.peek(offset)
      if (next === -1 || next === CHAR_SPACE || next === CHAR_TAB || next === CHAR_NEWLINE
        || next === 13 || next === 37) {
        return input.acceptToken(SpaceDelimitedLiteralArgContent, offset)
      }
    }
  },
  { contextual: false }
)

// helper function to look up charCodes
function _char(s) {
  return s.charCodeAt(0)
}

const CHAR_BACKSLASH = _char('\\')
const CHAR_OPEN_BRACE = _char('{')
const CHAR_OPEN_BRACKET = _char('[')
const CHAR_CLOSE_BRACE = _char('}')
const CHAR_TAB = _char('\t')
const CHAR_SPACE = _char(' ')
const CHAR_NEWLINE = _char('\n')

const lookaheadTokenizer = getToken =>
  new ExternalTokenizer(
    input => {
      for (let i = 0; i < MAX_ARGUMENT_LOOKAHEAD; ++i) {
        const next = input.peek(i)
        if (next === CHAR_SPACE || next === CHAR_TAB) {
          continue
        }
        const token = getToken(next)
        if (token) {
          input.acceptToken(token)
          return
        }
      }
    },
    { contextual: false, fallback: true }
  )

export const argumentListTokenizer = lookaheadTokenizer(next => {
  if (next === CHAR_OPEN_BRACE) {
    return hasMoreArguments
  } else {
    return endOfArguments
  }
})

export const argumentListWithOptionalTokenizer = lookaheadTokenizer(next => {
  if (next === CHAR_OPEN_BRACE || next === CHAR_OPEN_BRACKET) {
    return hasMoreArgumentsOrOptionals
  } else {
    return endOfArgumentsAndOptionals
  }
})

const CHAR_AT_SYMBOL = _char('@')

// TikZ's \\path takes coordinates. Only the url package's form opens a brace
// directly, and a name-only specializer could not tell the two apart.
const URL_PATH_COMMAND = '\\path'
export const urlPathTokenizer = new ExternalTokenizer(input => {
  for (let index = 0; index < URL_PATH_COMMAND.length; index++) {
    if (input.peek(index) !== URL_PATH_COMMAND.charCodeAt(index)) return
  }
  let offset = URL_PATH_COMMAND.length
  while (input.peek(offset) === 32 || input.peek(offset) === 9) offset++
  if (input.peek(offset) !== CHAR_OPEN_BRACE) return
  input.advance(URL_PATH_COMMAND.length)
  input.acceptToken(PathUrlCtrlSeq)
})

export const csnameTokenizer = new ExternalTokenizer(input => {
  let offset = 0
  let end = -1
  // look at the first character, we are looking for acceptable control sequence names
  // including @ signs, \\[a-zA-Z@]+
  const next = input.peek(offset)
  if (next === -1) {
    return
  }
  // reject anything not starting with a backslash,
  // we only accept control sequences
  if (next !== CHAR_BACKSLASH) {
    return
  }
  offset++
  for (;;) {
    const next = input.peek(offset)
    // stop when we reach the end of file or a non-csname character
    if (next === -1 || !(alphaChar(next) || next === CHAR_AT_SYMBOL)) {
      end = offset - 1
      break
    }
    end = offset
    offset++
  }
  if (end === -1) return
  // accept the content as a valid control sequence
  return input.acceptToken(Csname, end + 1)
})

const END_DOCUMENT_MARK = '\\end{document}'.split('').reverse()

export const trailingContentTokenizer = new ExternalTokenizer(input => {
  if (input.next === -1) return // no trailing content
  // Look back for end-document mark, bail out if any characters do not match
  for (let i = 1; i < END_DOCUMENT_MARK.length + 1; i++) {
    if (String.fromCharCode(input.peek(-i)) !== END_DOCUMENT_MARK[i - 1]) {
      return
    }
  }
  while (input.next === CHAR_SPACE || input.next === CHAR_NEWLINE) {
    const next = input.advance()
    if (next === -1) return input.acceptToken(TrailingWhitespaceOnly) // trailing whitespace only
  }
  // accept the all content up to the end of the document
  while (input.advance() !== -1) {
    //
  }
  return input.acceptToken(TrailingContent)
})

const refCommands = new Set([
  '\\fullref',
  '\\Vref',
  '\\autopageref',
  '\\autoref',
  '\\eqref',
  '\\labelcpageref',
  '\\labelcref',
  '\\lcnamecref',
  '\\lcnamecrefs',
  '\\namecref',
  '\\nameCref',
  '\\namecrefs',
  '\\nameCrefs',
  '\\thnameref',
  '\\thref',
  '\\titleref',
  '\\vrefrange',
  '\\Crefrange',
  '\\Crefrang',
  '\\fref',
  '\\pref',
  '\\tref',
  '\\Aref',
  '\\Bref',
  '\\Pref',
  '\\Sref',
  '\\vref',
  '\\nameref',
])

const refStarrableCommands = new Set([
  '\\vpageref',
  '\\vref',
  '\\zcpageref',
  '\\zcref',
  '\\zfullref',
  '\\zref',
  '\\zvpageref',
  '\\zvref',
  '\\cref',
  '\\Cref',
  '\\pageref',
  '\\ref',
  '\\Ref',
  '\\subref',
  '\\zpageref',
  '\\ztitleref',
  '\\vpagerefrange',
  '\\zvpagerefrange',
  '\\zvrefrange',
  '\\crefrange',
])

const citeCommands = new Set([
  '\\autocites',
  '\\Autocites',
  '\\Cite',
  '\\citeA',
  '\\citealp',
  '\\Citealp',
  '\\citealt',
  '\\Citealt',
  '\\citeauthorNP',
  '\\citeauthorp',
  '\\Citeauthorp',
  '\\citeauthort',
  '\\Citeauthort',
  '\\citeNP',
  '\\citenum',
  '\\citen',
  '\\citeonline',
  '\\cites',
  '\\Cites',
  '\\citeurl',
  '\\citeyearpar',
  '\\defcitealias',
  '\\fnotecite',
  '\\footcite',
  '\\footcitetext',
  '\\footfullcite',
  '\\footnotecites',
  '\\Footnotecites',
  '\\fullcite',
  '\\fullciteA',
  '\\fullciteauthor',
  '\\fullciteauthorNP',
  '\\maskcite',
  '\\maskciteA',
  '\\maskcitealp',
  '\\maskCitealp',
  '\\maskcitealt',
  '\\maskCitealt',
  '\\maskciteauthor',
  '\\maskciteauthorNP',
  '\\maskciteauthorp',
  '\\maskCiteauthorp',
  '\\maskciteauthort',
  '\\maskCiteauthort',
  '\\maskciteNP',
  '\\maskcitenum',
  '\\maskcitep',
  '\\maskCitep',
  '\\maskcitepalias',
  '\\maskcitet',
  '\\maskCitet',
  '\\maskcitetalias',
  '\\maskciteyear',
  '\\maskciteyearNP',
  '\\maskciteyearpar',
  '\\maskfullcite',
  '\\maskfullciteA',
  '\\maskfullciteauthor',
  '\\maskfullciteauthorNP',
  '\\masknocite',
  '\\maskshortcite',
  '\\maskshortciteA',
  '\\maskshortciteauthor',
  '\\maskshortciteauthorNP',
  '\\maskshortciteNP',
  '\\mautocite',
  '\\Mautocite',
  '\\mcite',
  '\\Mcite',
  '\\mfootcite',
  '\\mfootcitetext',
  '\\mparencite',
  '\\Mparencite',
  '\\msupercite',
  '\\mtextcite',
  '\\Mtextcite',
  '\\nocite',
  '\\nocitemeta',
  '\\notecite',
  '\\Parencite',
  '\\parencites',
  '\\Parencites',
  '\\pnotecite',
  '\\shortcite',
  '\\shortciteA',
  '\\shortciteauthor',
  '\\shortciteauthorNP',
  '\\shortciteNP',
  '\\smartcite',
  '\\Smartcite',
  '\\smartcites',
  '\\Smartcites',
  '\\supercite',
  '\\supercites',
  '\\textcite',
  '\\Textcite',
  '\\textcites',
  '\\Textcites',
])

const citeStarredCommands = new Set([
  '\\cite',
  '\\citeauthor',
  '\\Citeauthor',
  '\\citedate',
  '\\citep',
  '\\citepalias',
  '\\Citep',
  '\\citetitle',
  '\\citeyear',
  '\\parencite',
  '\\citet',
  '\\citetalias',
  '\\autocite',
  '\\Autocite',
])

const labelCommands = new Set(['\\label', '\\thlabel', '\\zlabel'])

const mathTextCommands = new Set(['\\text', '\\tag', '\\textrm', '\\intertext'])

const otherKnowncommands = {
  '\\hbox': HboxCtrlSeq,
  '\\title': TitleCtrlSeq,
  '\\author': AuthorCtrlSeq,
  '\\affil': AffilCtrlSeq,
  '\\affiliation': AffiliationCtrlSeq,
  '\\date': DateCtrlSeq,
  '\\documentclass': DocumentClassCtrlSeq,
  '\\usepackage': UsePackageCtrlSeq,
  '\\href': HrefCtrlSeq,
  '\\url': UrlCtrlSeq,
  '\\nolinkurl': UrlCtrlSeq,
  '\\verb': VerbCtrlSeq,
  '\\lstinline': LstInlineCtrlSeq,
  '\\Verb': LstInlineCtrlSeq,
  '\\mintinline': MintInlineCtrlSeq,
  '\\includegraphics': IncludeGraphicsCtrlSeq,
  '\\includesvg': IncludeSvgCtrlSeq,
  '\\caption': CaptionCtrlSeq,
  '\\def': DefCtrlSeq,
  '\\let': LetCtrlSeq,
  '\\left': LeftCtrlSeq,
  '\\right': RightCtrlSeq,
  '\\newcommand': NewCommandCtrlSeq,
  '\\renewcommand': RenewCommandCtrlSeq,
  '\\newenvironment': NewEnvironmentCtrlSeq,
  '\\renewenvironment': RenewEnvironmentCtrlSeq,
  '\\book': BookCtrlSeq,
  '\\part': PartCtrlSeq,
  '\\addpart': PartCtrlSeq,
  '\\chapter': ChapterCtrlSeq,
  '\\addchap': ChapterCtrlSeq,
  '\\section': SectionCtrlSeq,
  '\\addseq': SectionCtrlSeq,
  '\\subsection': SubSectionCtrlSeq,
  '\\subsubsection': SubSubSectionCtrlSeq,
  '\\paragraph': ParagraphCtrlSeq,
  '\\subparagraph': SubParagraphCtrlSeq,
  '\\input': InputCtrlSeq,
  '\\include': IncludeCtrlSeq,
  '\\subfile': SubfileCtrlSeq,
  '\\item': ItemCtrlSeq,
  '\\centering': CenteringCtrlSeq,
  '\\newtheorem': NewTheoremCtrlSeq,
  '\\theoremstyle': TheoremStyleCtrlSeq,
  '\\bibliography': BibliographyCtrlSeq,
  '\\bibliographystyle': BibliographyStyleCtrlSeq,
  '\\maketitle': MaketitleCtrlSeq,
  '\\textcolor': TextColorCtrlSeq,
  '\\colorbox': ColorBoxCtrlSeq,
  '\\hline': HLineCtrlSeq,
  '\\toprule': TopRuleCtrlSeq,
  '\\midrule': MidRuleCtrlSeq,
  '\\bottomrule': BottomRuleCtrlSeq,
  '\\multicolumn': MultiColumnCtrlSeq,
  '\\parbox': ParBoxCtrlSeq,
  '\\textbf': TextBoldCtrlSeq,
  '\\textit': TextItalicCtrlSeq,
  '\\textsc': TextSmallCapsCtrlSeq,
  '\\texttt': TextTeletypeCtrlSeq,
  '\\textmd': TextMediumCtrlSeq,
  '\\textsf': TextSansSerifCtrlSeq,
  '\\textsuperscript': TextSuperscriptCtrlSeq,
  '\\textsubscript': TextSubscriptCtrlSeq,
  '\\sout': TextStrikeOutCtrlSeq,
  '\\emph': EmphasisCtrlSeq,
  '\\underline': UnderlineCtrlSeq,
  '\\setlength': SetLengthCtrlSeq,
  '\\footnote': FootnoteCtrlSeq,
  '\\endnote': EndnoteCtrlSeq,
}
// specializer for control sequences
// return new tokens for specific control sequences
export const specializeCtrlSeq = name => {
  if (name === '\\begin') return Begin
  if (name === '\\end') return End
  if (refCommands.has(name)) {
    return RefCtrlSeq
  }
  if (refStarrableCommands.has(name)) {
    return RefStarrableCtrlSeq
  }
  if (citeCommands.has(name)) {
    return CiteCtrlSeq
  }
  if (citeStarredCommands.has(name)) {
    return CiteStarrableCtrlSeq
  }
  if (labelCommands.has(name)) {
    return LabelCtrlSeq
  }
  if (mathTextCommands.has(name)) {
    return MathTextCtrlSeq
  }
  return otherKnowncommands[name] || -1
}

const tabularEnvNames = new Set([
  'tabular',
  'xltabular',
  'tabularx',
  'longtable',
])

const equationEnvNames = new Set([
  'equation',
  'equation*',
  'displaymath',
  'displaymath*',
  'math',
  'math*',
  'multline',
  'multline*',
  'matrix',
  'tikzcd',
])

const equationArrayEnvNames = new Set([
  'array',
  'eqnarray',
  'eqnarray*',
  'align',
  'align*',
  'alignat',
  'alignat*',
  'flalign',
  'flalign*',
  'gather',
  'gather*',
  'pmatrix',
  'pmatrix*',
  'bmatrix',
  'bmatrix*',
  'Bmatrix',
  'Bmatrix*',
  'vmatrix',
  'vmatrix*',
  'Vmatrix',
  'Vmatrix*',
  'smallmatrix',
  'smallmatrix*',
  'split',
  'split*',
  'gathered',
  'gathered*',
  'aligned',
  'aligned*',
  'alignedat',
  'alignedat*',
  'cases',
  'cases*',
  'dcases',
  'dcases*',
  'rcases',
  'rcases*',
  'IEEEeqnarray',
  'IEEEeqnarray*',
  'subeqnarray',
  'subeqnarray*',
])

const verbatimEnvNames = new Set([
  'verbatim',
  'boxedverbatim',
  'lstlisting',
  'minted',
  'Verbatim',
  'lstlisting',
  'tcblisting',
  'codeexample',
  'comment',
  // Compatibility with shared/latexLiterals.ts; tested against that list.
  'verbatim*', 'BVerbatim', 'LVerbatim', 'SaveVerbatim', 'VerbatimOut',
  'bverbatim', 'bverbatim*', 'lverbatim', 'lverbatim*', 'saveverbatim', 'saveverbatim*', 'verbatimout',
  'verbatimwrite', 'lstlisting*', 'minted*', 'tcblisting*', 'pygmented', 'alltt',
  'filecontents', 'filecontents*', 'luacode', 'luacodestar',
])

const otherKnownEnvNames = {
  document: DocumentEnvName,
  tikzpicture: TikzPictureEnvName,
  figure: FigureEnvName,
  'figure*': FigureEnvName,
  subfigure: FigureEnvName,
  enumerate: ListEnvName,
  itemize: ListEnvName,
  table: TableEnvName,
  description: ListEnvName,
}

export const specializeEnvName = name => {
  if (tabularEnvNames.has(name)) {
    return TabularEnvName
  }
  if (equationEnvNames.has(name)) {
    return EquationEnvName
  }
  if (equationArrayEnvNames.has(name)) {
    return EquationArrayEnvName
  }
  if (verbatimEnvNames.has(name)) {
    return VerbatimEnvName
  }
  return Object.hasOwn(otherKnownEnvNames, name) ? otherKnownEnvNames[name] : -1
}

const otherKnownCtrlSyms = {
  '\\(': OpenParenCtrlSym,
  '\\)': CloseParenCtrlSym,
  '\\[': OpenBracketCtrlSym,
  '\\]': CloseBracketCtrlSym,
  '\\\\': LineBreakCtrlSym,
}

export const specializeCtrlSym = name => {
  return otherKnownCtrlSyms[name] || -1
}
