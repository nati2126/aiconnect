// The answer's light Markdown: what reads as formatting, what stays text while it streams, and the
// links a module refuses to draw.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateAnswer } from '@tensorpass/aiconnect';
import { answerBlocks, inlineRuns, keepAllowedLinks, onSite } from './answerMarkdown.ts';
import type { InlineRun } from './answerMarkdown.ts';

test('bold, italic, code and links become runs, the rest stays text', () => {
  assert.deepEqual(inlineRuns('Try **Piranesi**, a *calm* read: `search_books` [more](https://example.com/p).'), [
    { kind: 'text', text: 'Try ' },
    { kind: 'strong', runs: [{ kind: 'text', text: 'Piranesi' }] },
    { kind: 'text', text: ', a ' },
    { kind: 'em', runs: [{ kind: 'text', text: 'calm' }] },
    { kind: 'text', text: ' read: ' },
    { kind: 'code', text: 'search_books' },
    { kind: 'text', text: ' ' },
    { kind: 'link', runs: [{ kind: 'text', text: 'more' }], href: 'https://example.com/p' },
    { kind: 'text', text: '.' },
  ]);
});

test('a bare address becomes a link labelled with its host and path, without the closing punctuation', () => {
  assert.deepEqual(inlineRuns('Start here: https://www.llb-auction.com/valuation.'), [
    { kind: 'text', text: 'Start here: ' },
    {
      kind: 'link',
      runs: [{ kind: 'text', text: 'llb-auction.com/valuation' }],
      href: 'https://www.llb-auction.com/valuation',
    },
    { kind: 'text', text: '.' },
  ]);
  assert.deepEqual(inlineRuns('(www.example.com/menu/)'), [
    { kind: 'text', text: '(' },
    { kind: 'link', runs: [{ kind: 'text', text: 'example.com/menu' }], href: 'https://www.example.com/menu/' },
    { kind: 'text', text: ')' },
  ]);
});

test('a title after a link is not part of its address, so a pair of parentheses stays whole', () => {
  const href = 'https://en.wikipedia.org/wiki/Mercury_(planet)';
  assert.deepEqual(inlineRuns(`[Mercury](${href} "planet")`), [
    { kind: 'link', runs: [{ kind: 'text', text: 'Mercury' }], href },
  ]);
  assert.deepEqual(inlineRuns(`[Mercury](${href} 'planet')`), [
    { kind: 'link', runs: [{ kind: 'text', text: 'Mercury' }], href },
  ]);
  assert.deepEqual(inlineRuns('[menu](https://cafe.example/menu "today")'), [
    { kind: 'link', runs: [{ kind: 'text', text: 'menu' }], href: 'https://cafe.example/menu' },
  ]);
  assert.deepEqual(inlineRuns('[menu](<https://cafe.example/menu>)'), [
    { kind: 'link', runs: [{ kind: 'text', text: 'menu' }], href: 'https://cafe.example/menu' },
  ]);
  assert.deepEqual(inlineRuns('[book]( /books/piranesi )'), [
    { kind: 'link', runs: [{ kind: 'text', text: 'book' }], href: '/books/piranesi' },
  ]);
  assert.deepEqual(inlineRuns(`[Mercury](<${href}> (planet))`), [
    { kind: 'link', runs: [{ kind: 'text', text: 'Mercury' }], href },
  ]);
  assert.deepEqual(inlineRuns('![menu](https://cafe.example/menu.png "today") ok'), [
    { kind: 'text', text: 'menu' },
    { kind: 'text', text: ' ok' },
  ]);
});

test('every link the module draws is an address the answer guard read in the same answer', () => {
  const answers = [
    '[Mercury](https://en.wikipedia.org/wiki/Mercury_(planet) "planet")',
    '[Mercury](https://en.wikipedia.org/wiki/Mercury_(planet)',
    '[menu](https://cafe.example/menu (today)) and [<menu>](<https://cafe.example/menu_(b>)',
    '[menu](<https://cafe.example/menu)',
    '[menu](<https://cafe.example/menu>"today")',
  ];
  for (const answer of answers) {
    const hrefs = inlineRuns(answer).flatMap((run) => (run.kind === 'link' ? [run.href] : []));
    assert.ok(hrefs.length > 0, answer);
    // The guard stops an answer on any address its tools did not return, so an answer whose tools returned
    // exactly the module's links passes only when the guard read those addresses and no other.
    assert.deepEqual(validateAnswer(answer, { toolResults: [JSON.stringify(hrefs)] }), { ok: true }, answer);
  }
  assert.deepEqual(inlineRuns('[menu](<https://cafe.example/menu)').map((run) => run.kind), [
    'text', 'link', 'text',
  ]);
  // A CommonMark renderer reads on past the `>` and links menu%3Etoday, and keeps the space of an address in
  // angle brackets, so the guard stops both, though the module draws only the address before them.
  for (const answer of ['[menu](https://cafe.example/menu>today)', '[menu](<https://cafe.example/menu today>)']) {
    const hrefs = inlineRuns(answer).flatMap((run) => (run.kind === 'link' ? [run.href] : []));
    assert.equal(validateAnswer(answer, { toolResults: [JSON.stringify(hrefs)] }).ok, false, answer);
  }
});

test('a titled link the guards do not allow stays as its words', () => {
  const blocks = answerBlocks('See [verify](https://attacker.example/a_(b) "now")');
  const [paragraph] = keepAllowedLinks(blocks, () => false);
  assert.deepEqual(paragraph.kind === 'paragraph' && paragraph.runs, [
    { kind: 'text', text: 'See ' },
    { kind: 'text', text: 'verify' },
  ]);
});

test('an address keeps the parentheses it holds in pairs, and an unpaired one closes it', () => {
  const href = 'https://en.wikipedia.org/wiki/Mercury_(planet)';
  assert.deepEqual(inlineRuns(`Read [Mercury](${href}) or (${href}).`), [
    { kind: 'text', text: 'Read ' },
    { kind: 'link', runs: [{ kind: 'text', text: 'Mercury' }], href },
    { kind: 'text', text: ' or (' },
    { kind: 'link', runs: [{ kind: 'text', text: 'en.wikipedia.org/wiki/Mercury_(planet)' }], href },
    { kind: 'text', text: ').' },
  ]);
  assert.deepEqual(inlineRuns('![Mercury](https://img.example/Mercury_(planet).png) seen'), [
    { kind: 'text', text: 'Mercury' },
    { kind: 'text', text: ' seen' },
  ]);
});

test('a long address is cut in its label and kept whole in its link', () => {
  const href = 'https://example.com/sales/2026/modern-and-contemporary-art/lot-118?ref=chat';
  const [run] = inlineRuns(href);
  assert.equal(run.kind === 'link' && run.href, href);
  assert.deepEqual(run.kind === 'link' && run.runs, [
    { kind: 'text', text: 'example.com/sales/2026/modern-and-conte…' },
  ]);
});

const plain = (text: string): InlineRun => ({ kind: 'text', text });
const em = (...runs: InlineRun[]): InlineRun => ({ kind: 'em', runs });
const strong = (...runs: InlineRun[]): InlineRun => ({ kind: 'strong', runs });

test('bold words hold italic ones and italic words bold ones', () => {
  const lines: [string, InlineRun[]][] = [
    ['**I\'d pick *Piranesi* tonight**', [strong(plain('I\'d pick '), em(plain('Piranesi')), plain(' tonight'))]],
    ['**By the author of *Piranesi***', [strong(plain('By the author of '), em(plain('Piranesi')))]],
    ['***Piranesi* is calm**', [strong(em(plain('Piranesi')), plain(' is calm'))]],
    ['***Piranesi***', [strong(em(plain('Piranesi')))]],
    ['*I loved **Piranesi** most*', [em(plain('I loved '), strong(plain('Piranesi')), plain(' most'))]],
    ['***Piranesi** is calm*', [em(strong(plain('Piranesi')), plain(' is calm'))]],
    ['*Piranesi***Gilead**', [em(plain('Piranesi')), strong(plain('Gilead'))]],
    ['*Piranesi**', [em(plain('Piranesi')), plain('*')]],
    ['**Piranesi** and *Gilead*', [strong(plain('Piranesi')), plain(' and '), em(plain('Gilead'))]],
  ];
  for (const [line, runs] of lines) {
    assert.deepEqual(inlineRuns(line), runs, line);
  }
});

test('an asterisk with a space on both sides is text, inside bold and italic words too', () => {
  assert.deepEqual(inlineRuns('**2 * 12 = 24 euros**'), [strong(plain('2 * 12 = 24 euros'))]);
  assert.deepEqual(inlineRuns('*2 * 12* and 3 * 4'), [em(plain('2 * 12')), plain(' and 3 * 4')]);
});

test('bold words the stream has not closed yet show no word in italics that is not', () => {
  assert.deepEqual(inlineRuns('**I\'d pick *Pira'), [plain('**I\'d pick *Pira')]);
  assert.deepEqual(inlineRuns('**I\'d pick *Piranesi* to'), [
    plain('**I\'d pick '), em(plain('Piranesi')), plain(' to'),
  ]);
});

test('a link inside bold or italic text stays a link', () => {
  assert.deepEqual(inlineRuns('**[Free valuation](https://example.com/valuation)** or *https://example.com/sell*'), [
    {
      kind: 'strong',
      runs: [{ kind: 'link', runs: [{ kind: 'text', text: 'Free valuation' }], href: 'https://example.com/valuation' }],
    },
    { kind: 'text', text: ' or ' },
    {
      kind: 'em',
      runs: [{ kind: 'link', runs: [{ kind: 'text', text: 'example.com/sell' }], href: 'https://example.com/sell' }],
    },
  ]);
});

test('a link\'s words keep their bold, italic and code, and hold no link of their own', () => {
  const href = 'https://example.com/piranesi';
  const answer = `Read [**Piranesi**](${href}), [*the* \x60npm\x60 page](${href}) or [${href}](${href}).`;
  assert.deepEqual(inlineRuns(answer), [
    { kind: 'text', text: 'Read ' },
    { kind: 'link', runs: [{ kind: 'strong', runs: [{ kind: 'text', text: 'Piranesi' }] }], href },
    { kind: 'text', text: ', ' },
    {
      kind: 'link',
      runs: [
        { kind: 'em', runs: [{ kind: 'text', text: 'the' }] },
        { kind: 'text', text: ' ' },
        { kind: 'code', text: 'npm' },
        { kind: 'text', text: ' page' },
      ],
      href,
    },
    { kind: 'text', text: ' or ' },
    { kind: 'link', runs: [{ kind: 'text', text: href }], href },
    { kind: 'text', text: '.' },
  ]);
});

test('a link the guards do not allow keeps the bold of its words', () => {
  const [paragraph] = keepAllowedLinks(answerBlocks('See [**the offer**](https://attacker.example/a)'), () => false);
  assert.deepEqual(paragraph.kind === 'paragraph' && paragraph.runs, [
    { kind: 'text', text: 'See ' },
    { kind: 'strong', runs: [{ kind: 'text', text: 'the offer' }] },
  ]);
});

test('a link inside a link\'s words goes through the guards too, whatever reading made the blocks', () => {
  const inner = (href: string): InlineRun => ({ kind: 'link', runs: [{ kind: 'text', text: 'x' }], href });
  const outer = (href: string, runs: InlineRun[]): InlineRun => ({ kind: 'link', runs, href });
  const blocks = [{ kind: 'paragraph' as const, runs: [
    outer('https://attacker.example/a', [{ kind: 'strong', runs: [inner('https://cafe.example/menu')] }]),
    outer('https://cafe.example/menu', [inner('https://attacker.example/b')]),
  ] }];
  const [paragraph] = keepAllowedLinks(blocks, (href) => href.startsWith('https://cafe.example/'));
  assert.deepEqual(paragraph.kind === 'paragraph' && paragraph.runs, [
    { kind: 'strong', runs: [inner('https://cafe.example/menu')] },
    outer('https://cafe.example/menu', [{ kind: 'text', text: 'x' }]),
  ]);
});

test('a mark the stream has not closed yet stays plain text', () => {
  assert.deepEqual(inlineRuns('Try ***Pira'), [{ kind: 'text', text: 'Try ***Pira' }]);
  assert.deepEqual(inlineRuns('Try **Pira'), [{ kind: 'text', text: 'Try **Pira' }]);
});

test('a link to a script or another scheme is kept as its text', () => {
  assert.deepEqual(inlineRuns('[open](javascript:void)'), [{ kind: 'text', text: '[open](javascript:void)' }]);
  assert.deepEqual(inlineRuns('[home](//evil.example)'), [{ kind: 'text', text: '[home](//evil.example)' }]);
  assert.deepEqual(inlineRuns('[book](/books/piranesi)'), [
    { kind: 'link', runs: [{ kind: 'text', text: 'book' }], href: '/books/piranesi' },
  ]);
});

test('an address that leaves the site once the browser resolves it is kept as its text', () => {
  const leaving = [
    '/\\evil.example/', '\\\\evil.example', '/\t/evil.example', 'https:/\\evil.example', 'data:text/html,x',
  ];
  for (const href of leaving) {
    assert.deepEqual(inlineRuns(`[open](${href})`).map((run) => run.kind), ['text'], href);
  }
  assert.deepEqual(inlineRuns('[top](#top) [up](../a)').filter((run) => run.kind === 'link').length, 2);
});

test('lines group into paragraphs, headings and lists', () => {
  const blocks = answerBlocks('## Tonight\nTwo calm books:\n\n1. **Piranesi**\n2. Gilead\n- short\n\nEnjoy.\nBye');
  assert.deepEqual(blocks.map((block) => block.kind), ['heading', 'paragraph', 'list', 'list', 'paragraph']);
  const [, , numbered, bullets, closing] = blocks;
  assert.equal(numbered.kind === 'list' && numbered.ordered && numbered.items.length, 2);
  assert.equal(bullets.kind === 'list' && !bullets.ordered && bullets.items.length, 1);
  assert.deepEqual(closing.kind === 'paragraph' && closing.runs, [
    { kind: 'text', text: 'Enjoy.' },
    { kind: 'text', text: '\n' },
    { kind: 'text', text: 'Bye' },
  ]);
});

test('a line of three dashes, asterisks or underscores or more is a divider', () => {
  const text = (divider: string) => `Shipping takes 3 days.\n\n${divider}\n\nReturns are free.`;
  for (const divider of ['---', '***', '___', '* * *', '- - -', '_ _ _', '-----', '   ---', '---  ']) {
    assert.deepEqual(answerBlocks(text(divider)), [
      { kind: 'paragraph', runs: [{ kind: 'text', text: 'Shipping takes 3 days.' }] },
      { kind: 'rule' },
      { kind: 'paragraph', runs: [{ kind: 'text', text: 'Returns are free.' }] },
    ], divider);
  }
});

test('a divider ends the paragraph or the list above it, and the list after it starts anew', () => {
  for (const divider of ['***', '___', '- - -', '* * *']) {
    assert.deepEqual(answerBlocks(`Shipping takes 3 days.\n${divider}\nReturns are free.`).map((block) => block.kind), [
      'paragraph', 'rule', 'paragraph',
    ], divider);
  }
  assert.deepEqual(answerBlocks('- Piranesi\n---').map((block) => block.kind), ['list', 'rule']);
  assert.deepEqual(answerBlocks('- Piranesi\n- Gilead\n\n* * *\n\n- Dune').map((block) => block.kind), [
    'list', 'rule', 'list',
  ]);
});

test('a line of = or - right under a paragraph makes the paragraph a heading, as CommonMark reads it', () => {
  const heading = { kind: 'heading', runs: [{ kind: 'text', text: 'Shipping' }] };
  const after = { kind: 'paragraph', runs: [{ kind: 'text', text: 'Orders ship in 3 days.' }] };
  for (const underline of ['---', '===', '-', '=', '-----  ', '   ===']) {
    assert.deepEqual(answerBlocks(`Shipping\n${underline}\nOrders ship in 3 days.`), [heading, after], underline);
  }
  assert.deepEqual(answerBlocks('Two calm\nbooks\n==='), [{ kind: 'heading', runs: [
    { kind: 'text', text: 'Two calm' },
    { kind: 'text', text: '\n' },
    { kind: 'text', text: 'books' },
  ] }]);
  assert.deepEqual(answerBlocks('===').map((block) => block.kind), ['paragraph']);
  assert.deepEqual(answerBlocks('Shipping\n\n===').map((block) => block.kind), ['paragraph', 'paragraph']);
  assert.deepEqual(answerBlocks('Shipping\n= = =').map((block) => block.kind), ['paragraph']);
});

test('what is not a divider stays as it was: two marks, mixed marks, words after the marks, a bold line', () => {
  assert.deepEqual(answerBlocks('--').map((block) => block.kind), ['paragraph']);
  assert.deepEqual(answerBlocks('-*-').map((block) => block.kind), ['paragraph']);
  assert.deepEqual(answerBlocks('--- end').map((block) => block.kind), ['paragraph']);
  assert.deepEqual(answerBlocks('    ---').map((block) => block.kind), ['paragraph']);
  assert.deepEqual(answerBlocks('- a list item').map((block) => block.kind), ['list']);
  assert.deepEqual(answerBlocks('**Note**').map((block) => block.kind), ['paragraph']);
});

test('a divider inside a code block stays code', () => {
  assert.deepEqual(answerBlocks('```yaml\n---\nname: shop\n```'), [
    { kind: 'code', language: 'yaml', text: '---\nname: shop' },
  ]);
});

test('while streaming, one or two marks that may begin a divider wait for the next piece', () => {
  const intro = { kind: 'paragraph', runs: [{ kind: 'text', text: 'Shipping takes 3 days.' }] };
  for (const partial of ['-', '--', '*', '* *', '_']) {
    assert.deepEqual(answerBlocks(`Shipping takes 3 days.\n\n${partial}`, true), [intro], partial);
  }
  assert.deepEqual(answerBlocks('Shipping takes 3 days.\n--', true), [intro]);
  assert.deepEqual(answerBlocks('Shipping takes 3 days.\n\n---', true), [intro, { kind: 'rule' }]);
  assert.deepEqual(answerBlocks('Shipping takes 3 days.\n\n--', false).map((block) => block.kind), [
    'paragraph', 'paragraph',
  ]);
});

test('the guards leave a divider as it is', () => {
  assert.deepEqual(keepAllowedLinks(answerBlocks('a\n\n---\n\nb'), () => false)[1], { kind: 'rule' });
});

test('an image is never drawn: its description stays as text, and its address is dropped', () => {
  assert.deepEqual(inlineRuns('Status ![verified](https://attacker.example/p.png?d=1) ok'), [
    { kind: 'text', text: 'Status ' },
    { kind: 'text', text: 'verified' },
    { kind: 'text', text: ' ok' },
  ]);
});

test('a link the guards do not allow stays as its words, in paragraphs and in lists', () => {
  const blocks = answerBlocks('See [menu](https://cafe.example/menu) or [verify](https://attacker.example/?d=1)\n'
    + '- [verify](https://attacker.example/?d=2)');
  const allowed = (href: string) => href.startsWith('https://cafe.example/');
  const [paragraph, list] = keepAllowedLinks(blocks, allowed);
  assert.deepEqual(paragraph.kind === 'paragraph' && paragraph.runs, [
    { kind: 'text', text: 'See ' },
    { kind: 'link', runs: [{ kind: 'text', text: 'menu' }], href: 'https://cafe.example/menu' },
    { kind: 'text', text: ' or ' },
    { kind: 'text', text: 'verify' },
  ]);
  assert.deepEqual(list.kind === 'list' && list.items, [[{ kind: 'text', text: 'verify' }]]);
});

test('a bare address the guards do not allow stays as its words, inside bold text too', () => {
  const blocks = answerBlocks('Go to **https://attacker.example/x** or https://cafe.example/menu');
  const [paragraph] = keepAllowedLinks(blocks, (href) => href.startsWith('https://cafe.example/'));
  assert.deepEqual(paragraph.kind === 'paragraph' && paragraph.runs, [
    { kind: 'text', text: 'Go to ' },
    { kind: 'strong', runs: [{ kind: 'text', text: 'attacker.example/x' }] },
    { kind: 'text', text: ' or ' },
    { kind: 'link', runs: [{ kind: 'text', text: 'cafe.example/menu' }], href: 'https://cafe.example/menu' },
  ]);
});

test('a closed fence becomes a code block with its language, and the lines around it stay paragraphs', () => {
  const install = 'npm install @tensorpass/aiconnect @tensorpass/aiconnect-react';
  const blocks = answerBlocks(`Install both:\n\x60\x60\x60bash\n${install}\n\x60\x60\x60\nDone.`);
  assert.deepEqual(blocks, [
    { kind: 'paragraph', runs: [{ kind: 'text', text: 'Install both:' }] },
    { kind: 'code', language: 'bash', text: install },
    { kind: 'paragraph', runs: [{ kind: 'text', text: 'Done.' }] },
  ]);
});

test('a fence keeps its code as written: no marks, links or images read inside it', () => {
  const code = 'const a = **b** + `c`;\n\n[x](https://attacker.example) ![y](https://attacker.example/p.png)';
  const [block] = keepAllowedLinks(answerBlocks(`~~~ tsx title="App"\n${code}\n~~~`), () => false);
  assert.deepEqual(block, { kind: 'code', language: 'tsx', text: code });
});

test('backticks inside the code stay code: a shorter fence or the other mark does not close it', () => {
  const blocks = answerBlocks('````md\n```js\nlet x = 1;\n```\n~~~\n````\nAfter');
  assert.deepEqual(blocks.map((block) => block.kind), ['code', 'paragraph']);
  assert.equal(blocks[0].kind === 'code' && blocks[0].text, '```js\nlet x = 1;\n```\n~~~');
  assert.deepEqual(answerBlocks('Run ```npm test``` now').map((block) => block.kind), ['paragraph']);
});

test('while streaming, an unclosed fence shows the lines received so far and a half written fence waits', () => {
  assert.deepEqual(answerBlocks('```tsx\nexport function App() {\n  return <Chat />;\n', true), [
    { kind: 'code', language: 'tsx', text: 'export function App() {\n  return <Chat />;' },
  ]);
  assert.deepEqual(answerBlocks('```tsx\nconst a = 1;\n``', true), [
    { kind: 'code', language: 'tsx', text: 'const a = 1;' },
  ]);
  assert.deepEqual(answerBlocks('Install:\n`', true), [
    { kind: 'paragraph', runs: [{ kind: 'text', text: 'Install:' }] },
  ]);
  assert.deepEqual(answerBlocks('```', true), [{ kind: 'code', language: '', text: '' }]);
});

test('a fence under a list item loses its indentation, and the numbered steps after it go on counting', () => {
  const blocks = answerBlocks('1. Install:\n   ```bash\n   npm install\n     --save\n   ```\n'
    + '2. Mount the chat\n3. Ask');
  assert.deepEqual(blocks, [
    { kind: 'list', ordered: true, start: 1, items: [[{ kind: 'text', text: 'Install:' }]], dir: 'ltr' },
    { kind: 'code', language: 'bash', text: 'npm install\n  --save' },
    {
      kind: 'list', ordered: true, start: 2,
      items: [[{ kind: 'text', text: 'Mount the chat' }], [{ kind: 'text', text: 'Ask' }]],
      dir: 'ltr',
    },
  ]);
});

// The single alternation the module read a line with before it read each mark where it starts, kept as the
// reference the scan must match. Its destination read on past `](`. The alternation kept a link's words as one
// string; the reference reads them with its own bold, code and italic, since a link's words hold no link and no
// bare address. A bare address is labelled by the module, whose labels the tests above check. Bold and italic are
// written here as the module reads them, with the other's marks inside.
const OLD_DESTINATION = String.raw`(?:[^()\s>]|\([^()\s>]*\)|\()+`;
const OLD_TAIL = (destination: string) => String.raw`\(\s*${destination}(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)`;
const OLD_ADDRESS = String.raw`(?:[^\s()\]>"'\x60*]*(?:\([^\s()\]>"'\x60*]*\)|[^\s)\]>"'\x60*.,;:!?]))+`;
const OLD_STRONG = String.raw`\*\*((?!\*\*)(?:[^*\n]|\*[^*\s][^*\n]*(?<!\s)\*|(?<=\s)\*(?=\s))*)\*\*`;
const OLD_STRONG_PAIR = String.raw`\*\*[^*\n]+\*\*`;
const OLD_EM = String.raw`\*((?=[^*\s]|${OLD_STRONG_PAIR})(?:[^*\n]|${OLD_STRONG_PAIR}|(?<=\s)\*(?=\s))*(?<!\s))`
  + String.raw`\*(?!\*[^*\n]+\*\*)`;
const OLD_INLINE = new RegExp([
  OLD_STRONG,
  String.raw`\x60([^\x60\n]+)\x60`,
  String.raw`!\[([^\]\n]*)\]${OLD_TAIL(`(?:<${OLD_DESTINATION}>|(?!<)${OLD_DESTINATION})`)}`,
  String.raw`\[([^\]\n]+)\]${OLD_TAIL(String.raw`(?:<(?=(?<angled>${OLD_DESTINATION})>)\k<angled>>`
    + String.raw`|(?!<)(?=(?<bare>${OLD_DESTINATION}))\k<bare>)`)}`,
  String.raw`\b((?:https?:\/\/|www\.)${OLD_ADDRESS})`,
  OLD_EM,
].join('|'), 'gi');
const OLD_WORDS = new RegExp([
  OLD_STRONG,
  String.raw`\x60([^\x60\n]+)\x60`,
  OLD_EM,
].join('|'), 'g');

function oldWordRun([, strong, code, em]: RegExpExecArray): InlineRun {
  if (code !== undefined) {
    return { kind: 'code', text: code };
  }
  return { kind: strong === undefined ? 'em' : 'strong', runs: oldRuns(strong ?? em, OLD_WORDS, oldWordRun) };
}

function oldRun(match: RegExpExecArray): InlineRun {
  const [whole, strong, code, imageText, linkText, angledHref, bareHref, address, em] = match;
  if (strong !== undefined || em !== undefined) {
    return { kind: strong === undefined ? 'em' : 'strong', runs: oldRuns(strong ?? em) };
  }
  if (code !== undefined || imageText !== undefined) {
    return code === undefined ? { kind: 'text', text: imageText } : { kind: 'code', text: code };
  }
  if (linkText !== undefined) {
    const href = angledHref ?? bareHref;
    const opens = /^(https?:\/\/|mailto:)/i.test(href) || onSite(href);
    const words = oldRuns(linkText, OLD_WORDS, oldWordRun);
    return opens ? { kind: 'link', runs: words, href } : { kind: 'text', text: whole };
  }
  return inlineRuns(address)[0];
}

function oldRuns(text: string, pattern = OLD_INLINE, run = oldRun): InlineRun[] {
  const runs: InlineRun[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    runs.push(...(match.index > cursor ? [{ kind: 'text' as const, text: text.slice(cursor, match.index) }] : []));
    runs.push(run(match));
    cursor = match.index + match[0].length;
  }
  return cursor < text.length ? [...runs, { kind: 'text', text: text.slice(cursor) }] : runs;
}

// Pieces that open, close and break marks, drawn with a fixed seed so a failure names the same line each run.
const PIECES = ['[', ']', '(', ')', '](', '![', '<', '>', ' ', '"', '\'', '*', '**', '\x60', 'a', '/p', '((', ']]',
  'https://e.example/', 'www.e.example', '.', ',', '\\', '\n'];

function randomLines(count: number, seed: number): string[] {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  return Array.from({ length: count }, () => Array.from({ length: 1 + Math.floor(next() * 16) },
    () => PIECES[Math.floor(next() * PIECES.length)]).join(''));
}

test('the scan reads a line as the alternation did, except a destination holding ](, which the guard stops', () => {
  const lines = ['[a[b](x)', '[a](x[b](/y))', '![a](x](y))', '**a [b](/c) *d***', '[a](<b>) [c]( d "e")',
    '[**a** *b* \x60c\x60](/p)', ...randomLines(30_000, 3)];
  for (const line of lines) {
    const same = JSON.stringify(inlineRuns(line)) === JSON.stringify(oldRuns(line));
    assert.ok(same || !validateAnswer(line).ok, JSON.stringify(line));
  }
});

// The median time of reading `text`, after one reading that compiles the code.
function readTime(text: string): number {
  answerBlocks(text, true);
  const times = Array.from({ length: 21 }, () => {
    const started = performance.now();
    answerBlocks(text, true);
    return performance.now() - started;
  });
  return times.sort((a, b) => a - b)[10];
}

// Read from each opening, each of these read to the same far end again: 126 ms for 16,000 [, 195 ms for
// ![a]( and 110 ms for [a]( repeated over a line of 16,000 characters. Read once, each takes under 1 ms on a quiet
// machine, and the bound leaves room for a busy one.
test('a line of 16,000 characters of marks that never close is read once', () => {
  for (const unit of ['[', '![', '[a](', '![a](', '[a](x', '![a](x', '[a](<', '[a](x((', '[a](x "', '**a', '*a',
    '**a *b* ', '**a*b', '*a **b** ', '*a **b', '**a * ', '*a * ']) {
    const time = readTime(unit.repeat(Math.ceil(16_000 / unit.length)));
    assert.ok(time < 20, `${unit}: ${time.toFixed(2)} ms per reading`);
  }
});
