// The answer's text as the blocks a module draws: paragraphs, headings, bulleted or numbered lists,
// each made of inline runs (plain, bold, italic, code, link), fenced code blocks, dividers, GFM pipe tables
// (tableMarkdown.ts) and quotations. Models write
// light Markdown even when asked for plain text, so the module shows it as formatting. A line of three
// dashes, asterisks or underscores or more, spaced or not, is the divider a model writes between sections,
// and a line of `=` or `-` right under a paragraph turns that paragraph into a heading, as CommonMark reads
// both. A mark the stream has not closed yet stays plain text until its closing half arrives, while a code
// block shows the lines received so far as soon as its fence opens. An image is never drawn, since it would
// load by itself: its description stays as text. A bare web address becomes a link labelled with its
// host and path, and a link inside bold or italic text stays a link. A link's words show their bold, italic
// and code, and a link or an address inside them stays text. A link the conversation's guards do not allow
// stays as its words.
//
// A quotation is the run of lines that start with `>`. Its lines, without that mark, are read as an answer of
// their own, so a quotation holds paragraphs, lists, tables, code and quotations, down to QUOTE_DEPTH levels:
// deeper marks stay text, and every level reads its lines once more, so a line of marks costs a few readings
// at most. The line after a quotation that has no `>` starts a block of its own. A table or a quotation
// that has not arrived whole is drawn from the lines received so far, and what could be the start of its
// marks waits (a bare `>` draws nothing, a delimiter row of a table that is not whole waits for the rest of
// it, and a last line that starts with a pipe waits for the delimiter row that would make it a table's header),
// so the visitor never sees the marks themselves.

import { leadsToSitePage } from '@tensorpass/aiconnect';
import { readTable, waitsForTable } from './tableMarkdown.ts';
import type { TableAlign, TableSource } from './tableMarkdown.ts';
import { firstStrongDirection, listDirection, runsText, withDirection } from './textDirection.ts';

export type InlineRun =
  | { kind: 'text'; text: string }
  | { kind: 'strong'; runs: InlineRun[] }
  | { kind: 'em'; runs: InlineRun[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; runs: InlineRun[]; href: string };

export type AnswerBlock =
  | { kind: 'paragraph'; runs: InlineRun[] }
  | { kind: 'heading'; runs: InlineRun[] }
  // A list's direction is that of the text above it, or of its own first letter (listDirection).
  | { kind: 'list'; ordered: boolean; start?: number; items: InlineRun[][]; dir?: 'rtl' | 'ltr' }
  | { kind: 'code'; language: string; text: string }
  | { kind: 'rule' }
  // The direction is that of the first letter of the table or the quotation, where it has one.
  // `lastRowCells` counts the cells the last row holds before it is padded: the last of them is being written.
  | {
    kind: 'table'; align: TableAlign[]; header: InlineRun[][]; rows: InlineRun[][][]; lastRowCells: number;
    dir?: 'rtl' | 'ltr';
  }
  | { kind: 'quote'; blocks: AnswerBlock[]; dir?: 'rtl' | 'ltr' };

// A bare address ends before a space, a closing bracket, a quote or an asterisk, and never on the
// punctuation that closes a sentence: the same address the answer guard reads (WEB_ADDRESS in core). Its
// parentheses come in pairs, as in Wikipedia's `/wiki/Mercury_(planet)`, so a closing parenthesis with no
// opening one ends it. The address is read in pieces that each end on a letter or a pair, so the pair is
// tried as the address's end before its opening parenthesis is.
const ADDRESS_PAIR = String.raw`\([^\s()\]>"'\x60*]*\)`;
const BARE_ADDRESS = String.raw`(?:[^\s()\]>"'\x60*]*(?:${ADDRESS_PAIR}|[^\s)\]>"'\x60*.,;:!?]))+`;
// A link's destination is read as the answer guard reads it (MARKDOWN_DESTINATION in core's answerGuard.ts), so
// the module draws no address the guard did not check: no space and no `>`, its parentheses in pairs, an
// unpaired opening one kept and an unpaired closing one ending it. `(?=(…))\k<…>` takes the guard's whole
// destination and stops the regex from trying a shorter one: when a title followed the address, the shorter
// `Mercury_(planet` was taken, with the pair's closing parenthesis read as the link's end. In angle brackets,
// as CommonMark allows, the brackets are not part of the destination, and a destination without them never
// starts with `<`. A CommonMark title in double quotes, single quotes or parentheses may follow it after a
// space and is not shown. An image reads the same spellings, so an image with a title stays its description.
// The destination ends before a `](`, where the guard reads on and stops any answer whose destination holds
// one, so the module draws a link only where the two readings are the same. Read past it, each `[x](` of a
// run such as `[x](y[x](y…` read the destination to the run's end, 98 ms for a line of 16,000 characters.
const LINK_DESTINATION = String.raw`(?:[^()\s>\]]|\](?!\()|\([^()\s>]*\)|\()+`;
const LINK_TITLE = String.raw`(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?`;
const ANGLED_HREF = String.raw`<(?=(?<angled>${LINK_DESTINATION})>)\k<angled>>`;
const BARE_HREF = String.raw`(?!<)(?=(?<bare>${LINK_DESTINATION}))\k<bare>`;
const IMAGE_SOURCE = String.raw`(?:<${LINK_DESTINATION}>|(?!<)${LINK_DESTINATION})`;
const linkTail = (destination: string) => String.raw`\]\(\s*${destination}${LINK_TITLE}\s*\)`;
// The marks of a line, each read where it starts: bold, code, an image, a link, a bare address and italic, in
// that order where two may start at one position, as one alternation of them would read the line.
//
// Bold words may hold italic ones and italic words bold ones, as in `**I'd pick *Piranesi* tonight**`, so each
// reads past whole pairs of the other's marks, and past an asterisk with a space on both sides, as in `2 * 3`. An
// italic's closing asterisk follows no space, as in CommonMark, and is not the first of bold words' marks. A run
// of text holds no asterisk, so a line that closes none of its marks is still read once from each.
const SPACED_ASTERISK = String.raw`(?<=\s)\*(?=\s)`;
const EM_PAIR = String.raw`\*[^*\s][^*\n]*(?<!\s)\*`;
const STRONG_PAIR = String.raw`\*\*[^*\n]+\*\*`;
const STRONG_WORDS = String.raw`(?!\*\*)[^*\n]*(?:(?:${EM_PAIR}|${SPACED_ASTERISK})[^*\n]*)*`;
const EM_WORDS = String.raw`(?=[^*\s]|${STRONG_PAIR})[^*\n]*(?:(?:${STRONG_PAIR}|${SPACED_ASTERISK})[^*\n]*)*(?<!\s)`;
const STRONG = new RegExp(String.raw`\*\*(${STRONG_WORDS})\*\*`, 'y');
const CODE = /\x60([^\x60\n]+)\x60/y;
const IMAGE_TAIL = new RegExp(linkTail(IMAGE_SOURCE), 'y');
const LINK_TAIL = new RegExp(linkTail(`(?:${ANGLED_HREF}|${BARE_HREF})`), 'y');
const ADDRESS = new RegExp(String.raw`\b((?:https?:\/\/|www\.)${BARE_ADDRESS})`, 'iy');
const EM = new RegExp(String.raw`\*(${EM_WORDS})\*(?!\*[^*\n]+\*\*)`, 'y');
const LABEL_END = /[\]\n]/g;
const MARK_STARTS = new Set(['*', '\x60', '!', '[', 'h', 'H', 'w', 'W']);
const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*(\d+)[.)]\s+(.*)$/;
const HEADING = /^\s*#{1,6}\s+(.*)$/;
// A divider, as CommonMark reads one (a thematic break): three or more of the same mark, with spaces between
// them or not, indented by three spaces at most. It is read before a list item, since `* * *` and `- - -`
// start as bullets.
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
// A line of `=` or of `-` with no space between them, right under a paragraph, makes that paragraph a
// heading (a setext heading in CommonMark). It is read before the divider, since CommonMark gives `---`
// under a paragraph to the heading.
const UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
// A fence of three backticks or tildes or more opens a code block, the first word after it naming the
// code's language. A backtick fence's line holds no other backtick, as in CommonMark.
const FENCE = /^([ \t]*)(\x60{3,}|~{3,})(.*)$/;
const PARTIAL_FENCE = /^[ \t]*(\x60{1,2}|~{1,2})$/;
const PARTIAL_RULE = /^ {0,3}([-*_])(?:[ \t]*\1)?[ \t]*$/;
const QUOTE = /^ {0,3}>/;
// A line that starts with a pipe, which may be the header row of a table whose delimiter row has not arrived.
const TABLE_ROW = /^ {0,3}\|/;
const QUOTE_MARK = /^ {0,3}> ?/;
const QUOTE_DEPTH = 4;
const WEB_OR_MAIL = /^(https?:\/\/|mailto:)/i;
const SCHEME = /^https?:\/\//i;
const LABEL_LENGTH = 40;

// Whether `href` stays on the page's own site, read as the conversation's guards read it.
export function onSite(href: string): boolean {
  return leadsToSitePage(href, globalThis.location?.origin);
}

// Links open only to the web, to mail, or to a page of the site itself.
function opensSafely(href: string): boolean {
  return WEB_OR_MAIL.test(href) || onSite(href);
}

// A bare address as a reader scans it: the host without www and the path, cut at LABEL_LENGTH.
function addressLabel(href: string): string {
  const url = new URL(href);
  const label = `${url.host.replace(/^www\./i, '')}${url.pathname.replace(/\/$/, '')}`;
  return label.length > LABEL_LENGTH ? `${label.slice(0, LABEL_LENGTH - 1)}…` : label;
}

function addressRun(address: string): InlineRun {
  const href = SCHEME.test(address) ? address : `https://${address}`;
  return URL.canParse(href)
    ? { kind: 'link', runs: [{ kind: 'text', text: addressLabel(href) }], href }
    : { kind: 'text', text: address };
}

// A line as it is read: the end of the label read last, and the tail of a link or an image read at each `]`.
// Every `[` before one `]` has its label end there and shares its tail, so the line reads each once. Read from
// each `[`, a run of `[` read to the same `]` from each, 121 ms for a line of 16,000. `inLink` marks a link's
// words, where a link or a bare address stays as written, since a link holds no link.
interface LineReading {
  text: string;
  inLink: boolean;
  labelEnd: number;
  linkTails: Map<number, RegExpExecArray | null>;
  imageTails: Map<number, RegExpExecArray | null>;
}

interface Mark {
  end: number;
  run: InlineRun;
}

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

// The first `]` or line break at or after `from`, which ends a label that starts before it. A line asks with
// growing positions, so each stretch is searched once.
function labelEnd(reading: LineReading, from: number): number {
  if (from > reading.labelEnd) {
    reading.labelEnd = matchAt(LABEL_END, reading.text, from)?.index ?? reading.text.length;
  }
  return reading.labelEnd;
}

function tailAt(reading: LineReading, kind: 'link' | 'image', at: number): RegExpExecArray | null {
  const tails = kind === 'link' ? reading.linkTails : reading.imageTails;
  if (!tails.has(at)) {
    tails.set(at, matchAt(kind === 'link' ? LINK_TAIL : IMAGE_TAIL, reading.text, at));
  }
  return tails.get(at) ?? null;
}

// A link from the `[` at `at`. One the guards would not open stays as its whole text.
function linkAt(reading: LineReading, at: number): Mark | null {
  const close = labelEnd(reading, at + 1);
  const tail = close > at + 1 ? tailAt(reading, 'link', close) : null;
  if (!tail) {
    return null;
  }
  const end = close + tail[0].length;
  const href = tail.groups?.angled ?? tail.groups?.bare ?? '';
  const text = reading.text.slice(at + 1, close);
  const run: InlineRun = opensSafely(href)
    ? { kind: 'link', runs: readRuns(text, true), href }
    : { kind: 'text', text: reading.text.slice(at, end) };
  return { end, run };
}

// An image from the `!` at `at`, which stays its description.
function imageAt(reading: LineReading, at: number): Mark | null {
  if (reading.text[at + 1] !== '[') {
    return null;
  }
  const close = labelEnd(reading, at + 2);
  const tail = tailAt(reading, 'image', close);
  return tail ? { end: close + tail[0].length, run: { kind: 'text', text: reading.text.slice(at + 2, close) } } : null;
}

// Bold, code or italic from the `*` or backtick at `at`. Bold and italic words are read with the line's
// `inLink`, so bold words inside a link's words hold no link either.
function delimitedAt({ text, inLink }: LineReading, at: number): Mark | null {
  const strong = matchAt(STRONG, text, at);
  if (strong) {
    return { end: at + strong[0].length, run: { kind: 'strong', runs: readRuns(strong[1], inLink) } };
  }
  const code = matchAt(CODE, text, at);
  if (code) {
    return { end: at + code[0].length, run: { kind: 'code', text: code[1] } };
  }
  const em = matchAt(EM, text, at);
  return em ? { end: at + em[0].length, run: { kind: 'em', runs: readRuns(em[1], inLink) } } : null;
}

function markAt(reading: LineReading, at: number): Mark | null {
  const { text, inLink } = reading;
  if (text[at] === '!') {
    return imageAt(reading, at);
  }
  if (text[at] === '[') {
    return inLink ? null : linkAt(reading, at);
  }
  if (text[at] === '*' || text[at] === '\x60') {
    return delimitedAt(reading, at);
  }
  if (inLink) {
    return null;
  }
  const address = matchAt(ADDRESS, text, at);
  return address ? { end: at + address[0].length, run: addressRun(address[1]) } : null;
}

function readRuns(text: string, inLink: boolean): InlineRun[] {
  const reading: LineReading = { text, inLink, labelEnd: -1, linkTails: new Map(), imageTails: new Map() };
  const runs: InlineRun[] = [];
  let cursor = 0;
  for (let at = 0; at < text.length; at += 1) {
    const mark = MARK_STARTS.has(text[at]) ? markAt(reading, at) : null;
    if (!mark) {
      continue;
    }
    if (at > cursor) {
      runs.push({ kind: 'text', text: text.slice(cursor, at) });
    }
    runs.push(mark.run);
    cursor = mark.end;
    at = mark.end - 1;
  }
  if (cursor < text.length) {
    runs.push({ kind: 'text', text: text.slice(cursor) });
  }
  return runs;
}

// The runs of one line of the answer.
export function inlineRuns(text: string): InlineRun[] {
  return readRuns(text, false);
}

interface ListItemLine {
  ordered: boolean;
  number: number;
  text: string;
}

function listItem(line: string): ListItemLine | null {
  const bullet = BULLET.exec(line);
  if (bullet) {
    return { ordered: false, number: 1, text: bullet[1] };
  }
  const numbered = NUMBERED.exec(line);
  return numbered ? { ordered: true, number: Number(numbered[1]), text: numbered[2] } : null;
}

// Adds a list item to the list above it when that list has the same kind, else starts a list. A numbered
// list keeps the number of its first item, so the steps a code block splits go on counting. A list that has no
// direction yet takes that of the first item with a letter.
function addListItem(blocks: AnswerBlock[], item: ListItemLine): void {
  const runs = inlineRuns(item.text);
  const last = blocks.at(-1);
  if (last?.kind === 'list' && last.ordered === item.ordered) {
    last.items.push(runs);
    const dir = last.dir ?? firstStrongDirection(runsText(runs));
    if (dir) {
      last.dir = dir;
    }
    return;
  }
  const start = item.ordered ? { start: item.number } : {};
  const dir = listDirection(blocks, runs);
  blocks.push({ kind: 'list', ordered: item.ordered, ...start, items: [runs], ...(dir ? { dir } : {}) });
}

// Adds a line to the blocks read so far: an underline turns the paragraph right above it into a heading,
// a list item joins the list above it, a heading and a divider stand alone, and other lines join the
// paragraph above them until a blank line ends it.
function addLine(blocks: AnswerBlock[], line: string, afterBlank: boolean): void {
  const last = blocks.at(-1);
  const inParagraph = last?.kind === 'paragraph' && !afterBlank;
  if (inParagraph && UNDERLINE.test(line)) {
    blocks[blocks.length - 1] = { kind: 'heading', runs: last.runs };
    return;
  }
  if (RULE.test(line)) {
    blocks.push({ kind: 'rule' });
    return;
  }
  const item = listItem(line);
  if (item) {
    addListItem(blocks, item);
    return;
  }
  const heading = HEADING.exec(line);
  if (heading) {
    blocks.push({ kind: 'heading', runs: inlineRuns(heading[1]) });
    return;
  }
  if (inParagraph) {
    last.runs.push({ kind: 'text', text: '\n' }, ...inlineRuns(line));
    return;
  }
  blocks.push({ kind: 'paragraph', runs: inlineRuns(line) });
}

// The blocks with every link the guards do not allow turned back into its words, inside bold and
// italic text too. The words keep their own bold, italic and code. A link's words go through the same check,
// so the result holds whatever reading made the blocks. The cells of a table and the blocks of a quotation go
// through it as a paragraph does.
export function keepAllowedLinks(blocks: AnswerBlock[], allowed: (href: string) => boolean): AnswerBlock[] {
  const runs = (items: InlineRun[]): InlineRun[] => items.flatMap((run): InlineRun[] => {
    if (run.kind === 'strong' || run.kind === 'em' || (run.kind === 'link' && allowed(run.href))) {
      return [{ ...run, runs: runs(run.runs) }];
    }
    return run.kind === 'link' ? runs(run.runs) : [run];
  });
  const row = (cells: InlineRun[][]): InlineRun[][] => cells.map(runs);
  return blocks.map((block): AnswerBlock => {
    switch (block.kind) {
      case 'code':
      case 'rule':
        return block;
      case 'list':
        return { ...block, items: block.items.map(runs) };
      case 'table':
        return { ...block, header: row(block.header), rows: block.rows.map(row) };
      case 'quote':
        return { ...block, blocks: keepAllowedLinks(block.blocks, allowed) };
      default:
        return { ...block, runs: runs(block.runs) };
    }
  });
}

type CodeBlock = Extract<AnswerBlock, { kind: 'code' }>;

interface OpenCode {
  block: CodeBlock;
  marks: string;
  indent: number;
  lines: string[];
}

// Opens a code block on a fence line, after the blocks read so far.
function openCode(line: string, blocks: AnswerBlock[]): OpenCode | null {
  const fence = FENCE.exec(line);
  if (!fence) {
    return null;
  }
  const [, indent, marks, info] = fence;
  if (marks.startsWith('\x60') && info.includes('\x60')) {
    return null;
  }
  const block: CodeBlock = { kind: 'code', language: info.trim().split(/\s+/)[0], text: '' };
  blocks.push(block);
  return { block, marks, indent: indent.length, lines: [] };
}

// Adds a line to an open code block, or closes it on a fence of the same mark at least as long. Each
// line loses the fence's own indentation, so a block written under a list item keeps only its own. The block's
// text is joined once, when it closes or the answer ends (closeCode), since joining it at each line made a long
// block cost the square of its length.
function addCodeLine(code: OpenCode, line: string): OpenCode | null {
  const mark = line.trim();
  if (mark.length >= code.marks.length && [...mark].every((char) => char === code.marks[0])) {
    closeCode(code);
    return null;
  }
  const indent = Math.min(line.length - line.trimStart().length, code.indent);
  code.lines.push(line.slice(indent));
  return code;
}

function closeCode(code: OpenCode): void {
  code.block.text = code.lines.join('\n').trimEnd();
}

function tableBlock(source: TableSource): AnswerBlock {
  const cells = (row: string[]): InlineRun[][] => row.map(inlineRuns);
  return withDirection({
    kind: 'table',
    align: source.align,
    header: cells(source.header),
    rows: source.rows.map(cells),
    lastRowCells: source.lastRowCells,
  });
}

// A line that opens a block of its own, so it ends the table above it.
function opensBlock(line: string): boolean {
  return FENCE.test(line) || QUOTE.test(line) || HEADING.test(line) || RULE.test(line) || listItem(line) !== null;
}

// Adds the table that opens at `lines[at]`, if one does, and returns the lines it took.
function addTable(blocks: AnswerBlock[], lines: string[], at: number): number {
  const source = opensBlock(lines[at]) ? null : readTable(lines, at, opensBlock);
  if (source) {
    blocks.push(tableBlock(source));
  }
  return source?.taken ?? 0;
}

interface Reading {
  lines: string[];
  streaming: boolean;
  depth: number;
}

// Adds the quotation that starts at `lines[at]`, if one does, and returns the lines it took. Its lines are
// read again without their marks. Only a quotation at the end of the text may be the answer's streaming end.
function addQuote(blocks: AnswerBlock[], { lines, streaming, depth }: Reading, at: number): number {
  if (depth >= QUOTE_DEPTH || !QUOTE.test(lines[at])) {
    return 0;
  }
  let end = at + 1;
  while (end < lines.length && QUOTE.test(lines[end])) {
    end += 1;
  }
  const quoted = lines.slice(at, end).map((line) => line.replace(QUOTE_MARK, ''));
  const inner = readBlocks({ lines: quoted, streaming: streaming && end === lines.length, depth: depth + 1 });
  if (inner.length > 0) {
    blocks.push(withDirection({ kind: 'quote', blocks: inner }));
  }
  return end - at;
}

// Whether the last line may be the start of a fence (one or two backticks or tildes), of a divider or a
// heading's underline (one or two dashes, asterisks or underscores), or of a table's marks.
function endsInPartialMark(lines: string[]): boolean {
  const last = lines.at(-1) ?? '';
  return PARTIAL_FENCE.test(last) || PARTIAL_RULE.test(last) || waitsForTable(lines);
}

/** Where a block starts: its line, and whether a blank line or the start of the text came right before it. */
export interface BlockStart {
  line: number;
  afterBlank: boolean;
}

interface LinesState {
  reading: Reading;
  blocks: AnswerBlock[];
  afterBlank: boolean;
  code: OpenCode | null;
}

// Reads the line at `at` into the blocks and returns how many lines it took. A table or a quotation takes the
// lines that follow it too. A line that starts with a pipe at the end of a streaming answer waits.
function readLine(state: LinesState, at: number): number {
  const { lines, streaming } = state.reading;
  const line = lines[at];
  if (state.code) {
    state.code = addCodeLine(state.code, line);
    return 1;
  }
  state.code = openCode(line, state.blocks);
  if (state.code) {
    return 1;
  }
  if (!line.trim()) {
    state.afterBlank = true;
    return 1;
  }
  const taken = addQuote(state.blocks, state.reading, at) || addTable(state.blocks, lines, at);
  if (taken === 0 && streaming && at === lines.length - 1 && TABLE_ROW.test(line)) {
    return 1;
  }
  if (taken === 0) {
    addLine(state.blocks, line, state.afterBlank);
  }
  state.afterBlank = false;
  return Math.max(taken, 1);
}

/** The blocks read from `lines`, after the blocks `above` that the lines before them made, and where each starts. */
export interface LinesReading {
  blocks: AnswerBlock[];
  // The start of each block after `above`, by its line in `lines`.
  starts: BlockStart[];
}

/**
 * Reads `lines` after the blocks `above`, which the reading leaves as they are: the first line starts a block,
 * `afterBlank` says whether a blank line came before it. A reading of the whole text has no blocks above.
 */
export function readLines(reading: Reading, above: AnswerBlock[] = [], afterBlank = true): LinesReading {
  const { streaming } = reading;
  const lines = streaming && endsInPartialMark(reading.lines) ? reading.lines.slice(0, -1) : reading.lines;
  const state: LinesState = { reading: { ...reading, lines }, blocks: [...above], afterBlank, code: null };
  const starts: BlockStart[] = [];
  for (let at = 0; at < lines.length;) {
    const count = state.blocks.length;
    const start = { line: at, afterBlank: state.afterBlank };
    at += readLine(state, at);
    if (state.blocks.length > count) {
      starts.push(start);
    }
  }
  if (state.code) {
    closeCode(state.code);
  }
  return { blocks: state.blocks, starts };
}

function readBlocks(reading: Reading): AnswerBlock[] {
  return readLines(reading).blocks;
}

// The blocks of an answer. While it streams, a last line that may be the start of a mark waits for the next
// piece (endsInPartialMark), and so does a last line that starts with a pipe outside a table, which may be the
// header row of a table whose delimiter row is still to come, so the visitor never sees the marks themselves.
// A streaming answer is read through readAnswer (answerReading.ts), which reads only its end again.
export function answerBlocks(text: string, streaming = false): AnswerBlock[] {
  return readBlocks({ lines: text.split(/\r?\n/), streaming, depth: 0 });
}
