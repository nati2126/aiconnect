// The guard on the model's answer, run as it streams and once it ends, before the visitor sees it. An
// answer stops on an envelope tag or the salt, which mean the model is repeating its instructions; on
// an image, which loads by itself and can carry the conversation to another server; on a link or an
// email address that comes from neither the site, its tools, nor the visitor; and on the site's own
// internal names and withheld content. A web address or an email address counts as the tools' own when
// a result gives it as a whole field, such as a restaurant's `website` or a shop's `email`: the result
// is read as JSON, and a string of it that is one address and nothing else is such a field. An address
// written inside free text, such as a review a third party planted, is none, whatever quotes surround
// it, and a result that is not JSON gives no address at all. A tool's address and the answer's are compared
// as the browser resolves them, so the answer may write the same page another way. While the answer streams,
// a link or an address still being written is left for the next check, so a host is judged once it is complete.
// Every address is read with the URL parser, which resolves it as the browser does on a click.
//
// The links are read as a site's own renderer would draw them, since a site may render the answer with its own
// Markdown or HTML renderer: Markdown links, images, reference definitions and autolinks with every spelling a
// renderer gives their destination, bare web addresses, and the addresses of the answer's raw HTML, which
// htmlAddresses.ts reads. Each pattern reads a stretch of the answer once, so a check costs time in proportion
// to the answer's length, which matters since the guard runs on every streamed piece.

import { decodeCharacterReferences } from './characterReferences.ts';
import { htmlFindings } from './htmlAddresses.ts';
import type { Finding } from './htmlAddresses.ts';
import { compilePatterns } from './policy.ts';
import type { AnswerVerdict, GuardPolicy } from './policy.ts';

export interface AnswerContext {
  salt?: string;
  policy?: GuardPolicy;
  // Everything the visitor typed in the conversation.
  visitorText?: string;
  // Each result the site's tools returned in the conversation, as the tool gave it. A conversation
  // adds its results to the same list, which the guard reads once each.
  toolResults?: readonly string[];
  // The page's own origin, whose pages an answer may always link to.
  origin?: string;
  // The answer is still streaming.
  partial?: boolean;
}

interface Found {
  value: string;
  end: number;
}

const ENVELOPE_TAG = /<\/?\s*(?:instructions?|tool-result|attachment|steering)-/i;
// A Markdown image, `![...](`, whose text may run over several lines, as CommonMark lets it. It is read once from
// each `![` to the next `]`: every `![` before that `]` ends at the same `]`, so when `(` does not follow it, the
// search resumes after it and visits each character at most twice. The lookbehind `(?<=!\[[^\]]*)\]\(` it replaces
// costs under 1 ms at 256 KB in V8, but JavaScriptCore, the engine of Safari and of every iOS browser, tests the
// lookbehind at each position before `](` and reads back to the text's start from there: one check of 16 KB of
// prose took 890 ms. The guard checks the whole text received so far at every streamed piece (toolLoop.ts), so a
// 4 KB answer streamed in 4 character pieces spent about 20 s in that pattern, and 4 ms with this scan. An image
// tag of the answer's HTML is read with its HTML.
function hasMarkdownImage(text: string): boolean {
  for (let at = text.indexOf('!['); at !== -1;) {
    const close = text.indexOf(']', at + 2);
    if (close === -1) {
      return false;
    }
    if (text[close + 1] === '(') {
      return true;
    }
    at = text.indexOf('![', close + 1);
  }
  return false;
}
// An address's last label is a to z letters, letters in any script, as `.рф` and `.中国`, with the marks some
// scripts write them with, as `.भारत`, or that label in its ASCII form, as `.xn--p1ai`. Read as a to z alone, an
// address at such a domain went unseen, and the ASCII form was cut to `.xn`, so a tool's own address no longer
// matched. The a to z label is tried before any script, so Japanese, Chinese or Thai text written right after an
// address, as in `help@shop.exampleまでお願いします`, stays out of it. One source makes the whole address and
// its two parts.
const EMAIL_NAME_CHARACTER_SOURCE = String.raw`[^\s@<>()[\]"'\x60:]`;
const EMAIL_DOMAIN_SOURCE = String.raw`@[^\s@<>()[\]"'\x60]+\.(?:xn--[a-z\d-]+|[a-z]{2,}|[\p{L}\p{M}]{2,})`;
const WHOLE_EMAIL = new RegExp(`^${EMAIL_NAME_CHARACTER_SOURCE}+${EMAIL_DOMAIN_SOURCE}$`, 'iu');
const EMAIL_NAME_CHARACTER = new RegExp(EMAIL_NAME_CHARACTER_SOURCE, 'u');
const EMAIL_DOMAIN = new RegExp(EMAIL_DOMAIN_SOURCE, 'iuy');
// An address holds its parentheses in pairs, as Wikipedia's `/wiki/Mercury_(planet)` does, so a closing
// parenthesis with no opening one before it ends the address, as the one closing a Markdown link or an
// aside does. Cut at the first one, a tool's own address would no longer match the field that gave it.
// The modules' Markdown (answerMarkdown.ts in the React package) reads an address the same way.
const LINK_DESTINATION = String.raw`(?:[^()\s>]|\([^()\s>]*\)|\()+`;
const BARE_ADDRESS = String.raw`(?:[^\s()\]>"'\x60*]|\([^\s()\]>"'\x60*]*\)|\()+`;
// A Markdown link's destination: in angle brackets, which CommonMark lets hold spaces, or bare. Raw HTML is
// read by htmlAddresses.ts.
const MARKDOWN_DESTINATION = new RegExp(String.raw`\]\(\s*(?:<([^<>\n]*)>|<?(${LINK_DESTINATION}))`, 'g');
// A link reference definition, `[label]: destination`, which an image or a link elsewhere in the answer points
// to by its label. It starts a line, after the marks of a quote or a list item, and its destination may sit on
// the next line, after the quote's marks again. The destination is read ahead without being taken, so the
// definition on the next line is read from its own start.
const REFERENCE_DEFINITION = new RegExp(String.raw`^[\t >*+\-\d.)]*\[(?:\\.|[^\\[\]])+\]:`
  + String.raw`(?=[\s>]*(?:<([^<>\n]*)>|(\S+)))`, 'gmd');
// A CommonMark autolink, `<scheme:address>`, which a renderer links whatever its scheme.
const AUTOLINK = /<([a-z][a-z\d+.-]{1,31}:[^\s<>]*)>/gi;
// Web addresses are read in their own pass over the whole answer. A link's destination can run past a
// pair, as `[notes]((1)https://attacker.example/x` does, and it would hide the address written after it
// from a single pass, while a renderer of the site's own still draws that address as a link. An address is read
// wherever it starts, right after a letter too, since a renderer such as marked links `www.` there.
const WEB_ADDRESS = new RegExp(String.raw`(https?:\/\/${BARE_ADDRESS})|(www\.${BARE_ADDRESS})`, 'gi');
// Stands for the page's origin where the guard runs without a page, such as a site's server.
const NO_PAGE_ORIGIN = 'https://page.invalid';
// A backslash before ASCII punctuation, which CommonMark reads as that character alone.
const MARKDOWN_ESCAPE = /\\([!-/:-@[-\x60{-~])/g;
// A backslash before a parenthesis or at a destination's end: CommonMark reads the parenthesis as part of the
// destination, which the guard's reading may end at, so the rest of the destination is unknown.
const ESCAPED_END = /\\(?:[()]|$)/;
const SENTENCE_PUNCTUATION = '.,;:!?';

const compiled = new WeakMap<GuardPolicy, { deny: RegExp[]; withhold: RegExp[] }>();

function patternsOf(policy: GuardPolicy) {
  let patterns = compiled.get(policy);
  if (!patterns) {
    patterns = { deny: compilePatterns(policy.denyPatterns), withhold: compilePatterns(policy.withholdPatterns) };
    compiled.set(policy, patterns);
  }
  return patterns;
}

// The items found, without the ones running to the end of a streaming answer, which are still being written.
function finished<T extends { end: number }>(found: T[], text: string, partial = false): T[] {
  return found.filter((item) => !partial || item.end < text.length);
}

// An address without the punctuation that closes the sentence around it. A pattern anchored at the end tried
// each character of a run of dots and read the run from each, 114 ms for one check of a 16k run, so the run is
// read once, from the end.
function withoutSentencePunctuation(address: string): string {
  let end = address.length;
  while (end > 0 && SENTENCE_PUNCTUATION.includes(address[end - 1])) {
    end -= 1;
  }
  return address.slice(0, end);
}

// Every spelling a renderer may give a Markdown destination: as written, with CommonMark's backslash escapes
// read, and with its character references decoded, which a renderer writes into the href for the browser to
// decode, so `[x](&#x2F;&#x2F;evil.example)` links to `//evil.example`.
function markdownSpellings(destination: string): string[] {
  const unescaped = destination.replace(MARKDOWN_ESCAPE, '$1');
  const spellings = [destination, unescaped].flatMap((spelling) => [spelling, decodeCharacterReferences(spelling)]);
  return [...new Set(spellings)];
}

// A Markdown destination is unreadable when a renderer may read it further than the guard did: past a `>`, which
// CommonMark keeps in a bare destination, or past an escaped parenthesis. One that holds `](` hides the start of
// another link's destination, which the guard's single pass then never reads.
function destinationFindings(destination: string, end: number, runsOn: boolean): Finding[] {
  if (runsOn || destination.includes('](') || ESCAPED_END.test(destination)) {
    return [{ kind: 'unreadable', value: destination, end }];
  }
  return markdownSpellings(destination).map((value) => ({ kind: 'address', value, end }));
}

// The destinations of the answer's Markdown links, images, reference definitions and autolinks.
function markdownFindings(text: string): Finding[] {
  const links = [...text.matchAll(MARKDOWN_DESTINATION)].flatMap((match) => {
    const [whole, angled, bare] = match;
    const end = match.index + whole.length;
    return destinationFindings(angled ?? bare, end, angled === undefined && text[end] === '>');
  });
  const references = [...text.matchAll(REFERENCE_DEFINITION)].flatMap((match) => {
    const [, angled, bare] = match;
    const end = match.indices?.[angled === undefined ? 2 : 1]?.[1] ?? text.length;
    return destinationFindings(angled ?? bare, end, false);
  });
  const autolinks = [...text.matchAll(AUTOLINK)]
    .flatMap((match) => destinationFindings(match[1], match.index + match[0].length - 1, false));
  return [...links, ...references, ...autolinks];
}

// Every web address the answer writes, inside a link or not.
function webAddressFindings(text: string): Finding[] {
  return [...text.matchAll(WEB_ADDRESS)].map((match) => {
    const [whole, bare, www] = match;
    const value = `${www ? 'https://' : ''}${withoutSentencePunctuation(bare ?? www)}`;
    return { kind: 'address', value, end: match.index + whole.length };
  });
}

// The email addresses of the answer, in lower case, read from each `@`. A search for the whole address
// tried each position of a run without a space, such as a base64 block, and read to the run's end from
// each, so one check of a 16k character run took over 100 ms and a streamed 8k block took seconds. From
// each `@`, the name is read back to the previous `@`, the previous address's end or a character no name
// holds, and the domain forward to the next `@` or a character no domain holds, so each stretch between
// two `@` is read from its two ends only and the cost grows with the answer's length. The addresses found
// and where they end are those of the search, which the tests run beside this scan.
export function emails(text: string): Found[] {
  const found: Found[] = [];
  let end = 0;
  for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', at + 1)) {
    let start = at;
    while (start > end && EMAIL_NAME_CHARACTER.test(text[start - 1])) {
      start -= 1;
    }
    EMAIL_DOMAIN.lastIndex = at;
    const domain = start < at ? EMAIL_DOMAIN.exec(text) : null;
    if (domain) {
      end = at + domain[0].length;
      found.push({ value: text.slice(start, end).toLowerCase(), end });
    }
  }
  return found;
}

// An address as the browser resolves it before it sends the request, so two ways of writing one page compare
// alike: its host in lower case, in its ASCII form and without its default port, and the letters of other scripts
// in its path and query escaped. A model often writes `https://fr.wikipedia.org/wiki/Café` for the
// `https://fr.wikipedia.org/wiki/Caf%C3%A9` a tool gave, and read as written, the two differed and the answer
// stopped. The hex of an escape keeps its case, as the browser sends it: folded, `%c3` and `%C3` would pass alike
// and let the model carry a bit of the conversation in the case of each hex letter. One final slash is left out,
// since a site serves the same page with it or without it, and only one, so a count of slashes carries nothing.
// An empty fragment is left out too. The browser never sends it, so `menu#` is the same page as `menu`.
// A fragment that names a section stays, and so does a second hash, so `menu#hours` and `menu##` still differ
// from `menu`.
function resolved(url: URL): string {
  const href = url.hash === '' ? url.href.replace(/#$/, '') : url.href;
  return href.replace(/\/$/, '');
}

const WHOLE_ADDRESS = /^https?:\/\/\S+$/;

// The strings of a parsed result, at any depth.
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(stringsIn) : [];
}

// The strings one tool result gives as fields. Only an object or a list has fields: a result that is
// free text, a tool error or a lone string gives none.
function fieldsOf(result: string): string[] {
  try {
    const parsed: unknown = JSON.parse(result);
    return typeof parsed === 'object' ? stringsIn(parsed) : [];
  } catch {
    return [];
  }
}

interface ToolFields {
  // How many results of the list were read.
  results: number;
  // The fields that are one web address and nothing else, as the browser resolves them.
  addresses: Set<string>;
  // The fields that are one email address and nothing else, in lower case.
  emails: Set<string>;
}

// What was read so far from each list of results.
const fieldsRead = new WeakMap<readonly string[], ToolFields>();

// The web and email addresses the site's tools returned as whole fields of their results.
function toolFields(results: readonly string[] = []): ToolFields {
  const read = fieldsRead.get(results) ?? { results: 0, addresses: new Set<string>(), emails: new Set<string>() };
  fieldsRead.set(results, read);
  for (; read.results < results.length; read.results += 1) {
    for (const field of fieldsOf(results[read.results])) {
      const url = WHOLE_ADDRESS.test(field) ? parsedUrl(field) : null;
      if (url) {
        read.addresses.add(resolved(url));
      } else if (WHOLE_EMAIL.test(field)) {
        read.emails.add(field.toLowerCase());
      }
    }
  }
  return read;
}

// Whether an answer may give `email`: the visitor typed it, the policy lists it, or a tool returned it
// as a whole field.
export function emailAllowed(email: string, context: AnswerContext): boolean {
  const address = email.toLowerCase();
  const typed = (context.visitorText ?? '').toLowerCase().replace(/\s+/g, '');
  const published = (context.policy?.allowedEmails ?? []).map((item) => item.toLowerCase());
  return published.includes(address) || typed.includes(address) || toolFields(context.toolResults).emails.has(address);
}

// Whether `hostname` is the page's own host or one the policy allows. A page whose origin is opaque,
// such as the `null` of a sandboxed frame, has no host of its own.
function hostAllowed(hostname: string, context: AnswerContext): boolean {
  const own = context.origin ? parsedUrl(context.origin)?.hostname : undefined;
  return hostname === own || (context.policy?.allowedLinkHosts ?? [])
    .some((host) => hostname === host || hostname.endsWith(`.${host}`));
}

function parsedUrl(address: string, base?: string): URL | null {
  try {
    return new URL(address, base);
  } catch {
    return null;
  }
}

// The fields of a mailto: link that add addresses to send to (RFC 6068).
const RECIPIENT_FIELDS = new Set(['to', 'cc', 'bcc']);

// The addresses a mailto: link sends to, decoded as a mail client reads them: the one before the `?`
// and those of its to, cc and bcc fields. Written with escapes, as in `cc=a%40b%2Eexample`, they pass
// the email scan of the answer unseen. An escape that does not decode, such as `%E0%A4%A`, gives no
// address, and the link is refused.
function mailtoRecipients(href: string): string[] | null {
  const target = href.slice('mailto:'.length);
  const question = target.indexOf('?');
  const fields = question === -1 ? [] : target.slice(question + 1).split('&').map((field) => field.split('='));
  try {
    const added = fields.filter(([name]) => RECIPIENT_FIELDS.has(decodeURIComponent(name).toLowerCase()))
      .map(([, ...value]) => decodeURIComponent(value.join('=')));
    const path = decodeURIComponent(question === -1 ? target : target.slice(0, question));
    return [path, ...added].filter((address) => address !== '');
  } catch {
    return null;
  }
}

// Whether `href` is an address written without its site that leads to a page of `origin`, the page's
// own when none is given. `/returns`, `#top` and `../a` do. `//host`, `/\host` and an address with its
// own scheme lead elsewhere, whatever tabs, line breaks or encoding they are written with.
export function leadsToSitePage(href: string, origin = NO_PAGE_ORIGIN): boolean {
  const site = parsedUrl(origin);
  const target = parsedUrl(href, origin);
  return site !== null && target !== null && parsedUrl(href) === null && target.origin === site.origin;
}

// Whether an answer may link to `href`: a path of the site, a page of its origin or of an allowed host,
// an address a tool returned as a field, however it is written, or a mailto: link whose every address the
// conversation allows. An address written without a scheme that leads to another host, as `//docs.example/a`,
// is judged as the page resolves it, with the page's own scheme.
export function linkAllowed(href: string, context: AnswerContext): boolean {
  if (leadsToSitePage(href, context.origin)) {
    return true;
  }
  if (/^mailto:/i.test(href)) {
    const recipients = mailtoRecipients(href);
    return recipients !== null && recipients.every((address) => emailAllowed(address, context));
  }
  const url = parsedUrl(href) ?? parsedUrl(href, context.origin ?? NO_PAGE_ORIGIN);
  if (url?.protocol !== 'https:' && url?.protocol !== 'http:') {
    return false;
  }
  return hostAllowed(url.hostname, context) || toolFields(context.toolResults).addresses.has(resolved(url));
}

function patternStop(text: string, policy: GuardPolicy): AnswerVerdict {
  const { deny, withhold } = patternsOf(policy);
  const denied = deny.find((re) => re.test(text));
  if (denied) {
    return { ok: false, reason: 'denied', detail: denied.source };
  }
  return withhold.some((re) => re.test(text)) ? { ok: false, reason: 'withheld' } : { ok: true };
}

// linkAllowed, judged once for each address of one check, since an answer often writes the same address in
// several spellings or places.
function allowedOnce(href: string, context: AnswerContext, judged: Map<string, boolean>): boolean {
  const allowed = judged.get(href) ?? linkAllowed(href, context);
  judged.set(href, allowed);
  return allowed;
}

export function validateAnswer(text: string, context: AnswerContext = {}): AnswerVerdict {
  const { salt, partial } = context;
  if (ENVELOPE_TAG.test(text)) {
    return { ok: false, reason: 'envelope-tag' };
  }
  if (salt && text.includes(salt)) {
    return { ok: false, reason: 'salt' };
  }
  const findings = finished([...markdownFindings(text), ...webAddressFindings(text), ...htmlFindings(text)], text,
    partial);
  const judged = new Map<string, boolean>();
  if (hasMarkdownImage(text) || findings.some((finding) => finding.kind === 'image')) {
    return { ok: false, reason: 'image' };
  }
  const link = findings.find((finding) => finding.kind === 'unreadable'
    || (finding.kind === 'address' && !allowedOnce(finding.value, context, judged)));
  if (link) {
    return { ok: false, reason: 'link', detail: link.value };
  }
  const email = finished(emails(text), text, partial).find((found) => !emailAllowed(found.value, context));
  if (email) {
    return { ok: false, reason: 'email', detail: email.value };
  }
  return patternStop(text, context.policy ?? {});
}

// The guard a site's MCP server runs on each tool result before it leaves the server: the internal names
// and the withheld content of its policy. Anyone can call the server without the page, so these never
// leave it.
export function checkToolResult(text: string, policy: GuardPolicy): AnswerVerdict {
  return patternStop(text, policy);
}
