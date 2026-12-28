// .mjs, not TypeScript: imported by fetch.mjs in the lane process under test (plain node, no TS loader).
/**
 * What Telegram refuses in a rich message, as documented (https://core.telegram.org/bots/api#inputrichmessage, #inputrichblock,
 * #richtext, #rich-message-limits): the block and text types with their fields, exactly one kind of content, at most
 * 32,768 characters, 500 blocks (nested ones and list items included) and 16 levels.
 */
const MAX_CHARS = 32_768;
const MAX_BLOCKS = 500;
const MAX_LEVELS = 16;

/** The text types that only format another text (RichTextBold, …); the others are not used by the bot. */
const TEXT_TYPES = [
  'bold',
  'italic',
  'underline',
  'strikethrough',
  'spoiler',
  'subscript',
  'superscript',
  'marked',
  'code',
];
/** Block type → its fields: r required, o optional, by kind. */
const BLOCK_FIELDS = {
  paragraph: { text: 'text' },
  heading: { text: 'text', size: 'number' },
  pre: { text: 'text', language: 'string?' },
  footer: { text: 'text' },
  divider: {},
  blockquote: { blocks: 'blocks', credit: 'text?' },
  expandable_blockquote: { blocks: 'blocks', credit: 'text?' },
  details: { summary: 'text', blocks: 'blocks', is_open: 'true?' },
};

class Refused extends Error {}
const refuse = (reason) => {
  throw new Refused(reason);
};

/** Telegram's description of what is wrong with `message` (an InputRichMessage), or null when it takes it. */
export function richMessageProblem(message) {
  let chars = 0;
  let blocks = 0;
  const level = (depth) => depth > MAX_LEVELS && refuse('too many nested levels');

  function text(value, depth) {
    level(depth);
    if (typeof value === 'string') {
      chars += [...value].length;
      return value.trim().length > 0;
    }
    if (Array.isArray(value)) return value.map((item) => text(item, depth + 1)).some(Boolean);
    if (!value || typeof value !== 'object') refuse('RichText is expected');
    if (!TEXT_TYPES.includes(value.type)) refuse(`unknown RichText type "${value.type}"`);
    return text(value.text, depth + 1);
  }

  function field(block, name, kind, depth) {
    const value = block[name];
    if (value === undefined && kind.endsWith('?')) return;
    if (value === undefined) refuse(`${block.type}: "${name}" is required`);
    switch (kind.replace('?', '')) {
      case 'text':
        if (!text(value, depth + 1)) refuse(`${block.type}: "${name}" must be non-empty`);
        break;
      case 'blocks':
        list(value, depth + 1);
        break;
      case 'true':
        if (value !== true) refuse(`${block.type}: "${name}" must be True`);
        break;
      default:
        if (typeof value !== kind.replace('?', '')) refuse(`${block.type}: wrong "${name}"`);
    }
  }

  function list(value, depth) {
    level(depth);
    if (!Array.isArray(value) || !value.length) refuse('blocks must be a non-empty array');
    for (const block of value) {
      blocks++;
      const fields = BLOCK_FIELDS[block?.type];
      if (!fields) refuse(`unknown block type "${block?.type}"`);
      for (const name of Object.keys(block))
        if (name !== 'type' && !(name in fields)) refuse(`${block.type}: unknown field "${name}"`);
      for (const [name, kind] of Object.entries(fields)) field(block, name, kind, depth);
    }
  }

  try {
    const kinds = ['blocks', 'html', 'markdown'].filter((name) => message?.[name] !== undefined);
    if (kinds.length !== 1) refuse('exactly one of html, markdown, or blocks must be used');
    if (kinds[0] !== 'blocks') refuse('only blocks are faked');
    list(message.blocks, 1);
    if (chars > MAX_CHARS) refuse(`message is too long (${chars} characters)`);
    if (blocks > MAX_BLOCKS) refuse(`too many blocks (${blocks})`);
    return null;
  } catch (error) {
    if (error instanceof Refused) return error.message;
    throw error;
  }
}
