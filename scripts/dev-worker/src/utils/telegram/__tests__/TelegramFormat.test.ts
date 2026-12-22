/** Ported from telegram-format.test.mjs (expectations unchanged). */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  backgroundRestoreHtml,
  backgroundRestoreKeyboard,
} from '../../background/BackgroundKeyboards';
import {
  permissionHtml,
  permissionKeyboard,
  planKeyboard,
  questionHtml,
  questionKeyboard,
} from '../../claude/InteractionKeyboards';
import {
  effortKeyboard,
  modelKeyboard,
  modelText,
  modeKeyboard,
} from '../../settings/SettingsKeyboards';
import { voiceKeyboard, voiceText } from '../../voice/VoiceKeyboards';
import {
  CALLBACK_DATA_MAX,
  FOLD_SECTION_LINES,
  inlineHtml,
  markdownBlocks,
  parseCallback,
  planMessages,
  planSlug,
  planTitle,
  tableText,
} from '../TelegramFormat';
import { EFFORT_LEVELS } from '../../../constants/chat';
import { createTranslator } from '../../../test-utils';

const en = createTranslator();
const uk = createTranslator('uk');

test('inline Markdown becomes Telegram HTML, the rest is escaped', () => {
  assert.equal(
    inlineHtml('**Bold** and *it* with `a<b>` & [link](https://x.y/z)'),
    '<b>Bold</b> and <i>it</i> with <code>a&lt;b&gt;</code> &amp; <a href="https://x.y/z">link</a>'
  );
  assert.equal(inlineHtml('snake_case_name stays'), 'snake_case_name stays');
  assert.equal(inlineHtml('`**not bold**`'), '<code>**not bold**</code>');
});

test('blocks: headings, bullets, numbers, code, tables, quotes', () => {
  const html = markdownBlocks(
    [
      '# Title',
      '### Sub',
      '- one',
      '  - nested',
      '- [x] done',
      '2. step',
      '> note',
      '```',
      'if (a < b) {}',
      '```',
      '| A | Bee |',
      '|---|-----|',
      '| 1 | 2 |',
    ].join('\n')
  ).map((b) => b.html);
  assert.deepEqual(html, [
    '<b>Title</b>',
    '<b><i>Sub</i></b>',
    '• one',
    '   ◦ nested',
    '• ☑️ done',
    '<b>2.</b> step',
    '┃ <i>note</i>',
    '<pre>if (a &lt; b) {}</pre>',
    '<pre>A │ Bee\n──┼────\n1 │ 2</pre>',
  ]);
});

test('tables are aligned by the widest cell', () => {
  assert.equal(
    tableText(['| x | long |', '|--|--|', '| **wide cell** | y |']),
    ['x         │ long', '──────────┼─────', 'wide cell │ y'].join('\n')
  );
});

test('plan: long sections are folded, short ones are not, header first', () => {
  const long = Array.from({ length: FOLD_SECTION_LINES + 2 }, (_, i) => `- item ${i}`).join('\n');
  const [message, ...rest] = planMessages(
    `# Plan\n\n## Short\n\ntext\n\n## Long\n\n${long}`,
    'HEADER'
  );
  assert.equal(rest.length, 0);
  assert.ok(message.startsWith('HEADER\n\n<b>Plan</b>'));
  assert.match(message, /<b>Short<\/b>\ntext/);
  assert.match(message, /<b>Long<\/b>\n<blockquote expandable>• item 0/);
  assert.equal((message.match(/<blockquote/g) ?? []).length, 1);
});

test('plan: split into messages under the limit with tags never cut', () => {
  const sections = Array.from(
    { length: 30 },
    (_, i) => `## Section ${i}\n\n${'Some **bold** words & more. '.repeat(20)}`
  ).join('\n\n');
  const messages = planMessages(`# Big\n\n${sections}`, 'H', 1500);
  assert.ok(messages.length > 3);
  for (const message of messages) {
    assert.ok(message.length <= 1500, `${message.length}`);
    assert.equal((message.match(/<b>/g) ?? []).length, (message.match(/<\/b>/g) ?? []).length);
  }
  const huge = planMessages(`# Code\n\n\`\`\`\n${'x = 1 & 2\n'.repeat(400)}\`\`\``, 'H', 1000);
  for (const message of huge) {
    assert.ok(message.length <= 1000);
    assert.equal((message.match(/<pre>/g) ?? []).length, (message.match(/<\/pre>/g) ?? []).length);
    assert.doesNotMatch(message, /&(?!amp;|lt;|gt;)/);
  }
});

test('plan title and slug', () => {
  assert.equal(planTitle(en, 'Intro\n## **Add** `modes` to the bot\n'), 'Add modes to the bot');
  assert.equal(planTitle(en, ''), 'Plan');
  assert.equal(planTitle(uk, ''), 'План');
  assert.equal(
    planSlug('Add modes: /mode & plans!', new Date('2026-11-09T14:05:33Z')),
    '2026-11-09T14-05-add-modes-mode-plans'
  );
  assert.equal(planSlug('План', new Date('2026-11-09T14:05:33Z')), '2026-11-09T14-05');
});

test('question keyboard: options, multi-select marks, own answer; data within 64 bytes', () => {
  const question = {
    header: 'Lib',
    question: 'Which <one>?',
    multiSelect: true,
    options: [
      { label: 'A', description: 'first' },
      { label: 'B', description: 'second' },
    ],
  };
  const rows = questionKeyboard(en, 'abc123', 1, question, new Set([1])).inline_keyboard;
  assert.deepEqual(
    rows.map((row) => [row[0].text, row[0].callback_data]),
    [
      ['⬜ A', 'q:abc123:1.0'],
      ['☑️ B', 'q:abc123:1.1'],
      ['✅ Done', 'q:abc123:1.done'],
      ['✏️ Own answer', 'q:abc123:1.own'],
    ]
  );
  assert.deepEqual(
    questionKeyboard(uk, 'abc123', 1, question)
      .inline_keyboard.slice(-2)
      .map((row) => row[0].text),
    ['✅ Готово', '✏️ Свій варіант']
  );
  assert.match(questionHtml(en, question, 1, 2), /Which &lt;one&gt;\?/);
  assert.match(questionHtml(en, question, 1, 2), /\(2\/2\)/);
  assert.match(questionHtml(en, question, 1, 2), /mark them and press “Done”/);
  const single = questionKeyboard(en, 'id', 0, { ...question, multiSelect: false }).inline_keyboard;
  assert.equal(single.length, 3);
  assert.equal(single[0][0].text, 'A');
  for (const keyboard of [
    planKeyboard(en, 'zzzzzzzz'),
    permissionKeyboard(en, 'zzzzzzzz', true),
    modeKeyboard(en, 'auto'),
  ]) {
    for (const row of keyboard.inline_keyboard) {
      for (const button of row)
        assert.ok(Buffer.byteLength(String(button.callback_data)) <= CALLBACK_DATA_MAX);
    }
  }
});

test('callback data parsing', () => {
  assert.deepEqual(parseCallback('q:abc:1.2'), { kind: 'q', id: 'abc', value: '1.2' });
  assert.deepEqual(parseCallback('mode:auto'), { kind: 'mode', id: 'auto', value: '' });
  assert.deepEqual(parseCallback(undefined), { kind: '', id: undefined, value: '' });
});

test('mode keyboard marks the current mode and the default', () => {
  const texts = modeKeyboard(en, 'plan').inline_keyboard.map((row) => row[0].text);
  assert.deepEqual(texts, ['🚀 bypass (default)', '🤖 auto', '✋ manual', '✓ 📋 plan']);
  assert.equal(modeKeyboard(uk, 'plan').inline_keyboard[0][0].text, '🚀 bypass (дефолт)');
});

test('permission prompt shows the command or the edit as a diff, escaped', () => {
  const bash = permissionHtml(
    en,
    'Bash',
    { command: 'rm -rf <dir>', description: 'Clean' },
    { title: 'Run it?' }
  );
  assert.match(bash, /<b>Run it\?<\/b>/);
  assert.match(bash, /<pre>rm -rf &lt;dir&gt;<\/pre>/);
  const editHtml = permissionHtml(en, 'Edit', {
    file_path: '/a.js',
    old_string: 'x',
    new_string: 'y',
  });
  assert.match(editHtml, /<pre>- x\n\+ y<\/pre>/);
  assert.match(editHtml, /Claude wants to use Edit/);
  assert.match(permissionHtml(uk, 'Edit'), /Claude хоче використати Edit/);
  assert.equal(permissionKeyboard(en, 'i', false).inline_keyboard.length, 1);
});

test('permission prompt names a file once', () => {
  const FILE = '/home/worker/project/a.ts';
  const content = { file_path: FILE, content: 'x' };
  // Without a title or description that names it: the path line
  assert.equal(permissionHtml(en, 'Write', content).split(FILE).length - 1, 1);
  for (const options of [
    { title: `Claude wants to create ${FILE}` },
    { description: `Write ${FILE}` },
  ]) {
    const html = permissionHtml(en, 'Write', content, options);
    assert.equal(html.split(FILE).length - 1, 1, html);
    assert.doesNotMatch(html, /<code>/);
    assert.match(html, /<pre>x<\/pre>/);
  }
});

test('model and effort keyboards', () => {
  const models = [
    { value: 'opus', displayName: 'Opus', description: 'Most capable' },
    { value: 'sonnet', displayName: 'Sonnet', description: '' },
  ];
  const resolved = { opus: 'claude-opus-5-6' };
  const rows = modelKeyboard(en, models, 'sonnet', { lane: 'w', resolved }).inline_keyboard;
  assert.deepEqual(
    rows.map((row) => [row[0].text, row[0].callback_data]),
    [
      ['Opus (5.6)', 'model:0:w'],
      ['✓ Sonnet', 'model:1:w'],
      ['🕓 Previous versions', 'model:previous:w'],
    ]
  );
  const text = modelText(en, models, 'sonnet', { header: 'Model', resolved });
  assert.match(text, /<b>Opus<\/b> <code>opus<\/code> \(claude-opus-5-6\)\nMost capable/);
  assert.match(text, /^Model: <b>sonnet<\/b>/);
  const effort = effortKeyboard(en, ['low', 'high'], 'high').inline_keyboard;
  assert.deepEqual(
    effort[0].map((b) => [b.text, b.callback_data]),
    [
      ['low', 'effort:low'],
      ['✓ high', 'effort:high'],
    ]
  );
  assert.equal(effort[1][0].text, 'model default');
  assert.equal(
    effortKeyboard(uk, EFFORT_LEVELS, null).inline_keyboard[1][0].text,
    '✓ за замовчуванням моделі'
  );
});

test('voice keyboard: modes, models two per row, voices three per row, samples and comparison', () => {
  const rows = voiceKeyboard(
    en,
    ['Aoede', 'Kore', 'Leda', 'Zephyr'],
    'on',
    'Kore',
    'lite38'
  ).inline_keyboard;
  assert.deepEqual(
    rows.map((row) => row.map((b) => [b.text, b.callback_data])),
    [
      [
        ['auto', 'voice:mode:auto'],
        ['✓ on', 'voice:mode:on'],
        ['off', 'voice:mode:off'],
      ],
      [
        ['Chirp 3 HD', 'voice:model:chirp3'],
        ['Gemini 3.8 Flash', 'voice:model:flash38'],
      ],
      [['✓ Gemini 3.8 Flash-Lite', 'voice:model:lite38']],
      [
        ['Aoede', 'voice:name:Aoede'],
        ['✓ Kore', 'voice:name:Kore'],
        ['Leda', 'voice:name:Leda'],
      ],
      [['Zephyr', 'voice:name:Zephyr']],
      [
        ['🔈 Voice samples', 'voice:samples'],
        ['🎧 Compare models', 'voice:compare'],
      ],
    ]
  );
  assert.match(
    voiceText(en, 'on', 'Kore', 'flash38'),
    /<b>on<\/b> · model <b>Gemini 3\.8 Flash<\/b> · voice <b>Kore<\/b>/
  );
  // What each model is like, in the chat language
  assert.match(voiceText(en, 'on', 'Kore'), /<b>Gemini 3\.8 Flash-Lite<\/b>: natural and faster/);
  assert.match(voiceText(uk, 'on', 'Kore'), /<b>Gemini 3\.8 Flash<\/b>: найприродніші/);
  assert.match(voiceText(en, 'on', 'Kore'), /model <b>Chirp 3 HD<\/b>/);
  assert.match(voiceText(en, 'on', 'Kore'), /<b>auto<\/b>: to your voice messages/);
  assert.match(voiceText(uk, 'on', 'Kore'), /модель <b>Chirp 3 HD<\/b>/);
});

test('background restore offer: tasks with command / prompt and purpose; toggles and decisions', () => {
  const records = [
    {
      taskType: 'local_bash',
      tool: 'Bash',
      description: 'Watch <CI>',
      command: 'gh run watch 1',
      purpose: 'fix',
      startedAt: '2026-11-09T15:00:00Z',
    },
    {
      taskType: 'local_agent',
      description: 'Review',
      prompt: 'Review the worker',
      subagentType: 'general-purpose',
    },
  ];
  const html = backgroundRestoreHtml(en, records, { timeZone: 'Europe/Warsaw' });
  assert.match(
    html,
    /<b>1\.<\/b> 💻 Bash · Watch &lt;CI&gt;\n<pre>gh run watch 1<\/pre>\nPurpose \(your message\): “fix”\nStarted: 09\/11, 16:00/
  );
  assert.match(
    html,
    /<b>2\.<\/b> 🤖 subagent general-purpose · Review\nTask: <i>Review the worker<\/i>/
  );
  assert.match(html, /Restore\?/);
  assert.match(
    backgroundRestoreHtml(uk, records, { timeZone: 'Europe/Warsaw' }),
    /Мета \(твоє повідомлення\): «fix»\nЗапущено: 09\.11, 16:00/
  );
  const decided = backgroundRestoreHtml(en, records, {
    picked: new Set([1]),
    decision: 'restore',
  });
  assert.match(decided, /✗ <b>1\.<\/b>/);
  assert.match(decided, /✓ <b>2\.<\/b>/);
  assert.doesNotMatch(decided, /Restore\?/);
  const rows = backgroundRestoreKeyboard(en, 'id1', records, new Set([0])).inline_keyboard;
  assert.deepEqual(
    rows.map((row) => row.map((b) => [b.text, b.callback_data])),
    [
      [['☑️ 1. Watch <CI>', 'bg:id1:0']],
      [['⬜ 2. Review', 'bg:id1:1']],
      [['✅ Restore the picked ones (1)', 'bg:id1:picked']],
      [
        ['♻️ Restore all', 'bg:id1:all'],
        ['🚫 None', 'bg:id1:none'],
      ],
    ]
  );
  assert.equal(backgroundRestoreKeyboard(en, 'id1', records).inline_keyboard.length, 3);
});
