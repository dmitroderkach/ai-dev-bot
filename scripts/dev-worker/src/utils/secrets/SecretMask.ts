/**
 * Secrets replaced in a text before it is stored or shown (the step details of a turn: commands and their output): the
 * process's own secret values and everything that looks like a credential. In doubt it masks. Every pattern is linear in
 * the text's length: a repeated part never overlaps with what follows it, and a scan never starts twice in one run.
 */
import { REDACTED, scrub } from '../workflows/ScrubSecrets';

/** Tokens known by their own shape, wherever they stand. */
const TOKENS: readonly RegExp[] = [
  // GitHub (an installation token may carry dots and underscores)
  /gh[pousr]_[A-Za-z0-9_.-]{16,}/g,
  /github_pat_\w{16,}/g,
  // AWS: access key ids, session tokens
  /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g,
  /(?:IQoJ|FwoG|FQoG)[A-Za-z0-9+/=]{60,}/g,
  // Anthropic, Google (API key, OAuth access token), Slack
  /sk-ant-[\w-]{8,}/g,
  /AIza[\w-]{30,}/g,
  /ya29\.[\w.-]{20,}/g,
  /xox[a-z]-[A-Za-z0-9-]{8,}/g,
  /xapp-[A-Za-z0-9-]{8,}/g,
  // A Telegram bot token
  /(?<!\d)\d{6,12}:[\w-]{35}(?![\w-])/g,
  // A JWT: at the start of a word, or after an escaped line end
  /(?:(?<![\w-])|(?<=\\[nrt]))eyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]*)?/g,
];

/** A password in a URL (`https://user:password@host`), with what is before it. */
const URL_PASSWORD = /(:\/\/[^\s/:@"'`]{0,200}:)([^\s/@"'`]{1,1000})(?=@)/g;
/** `curl -u user:password`. */
const USER_PASSWORD = /(\s(?:-u|--user)[ \t]{1,8}["']?[^\s:"'$]{1,200}:)([^\s"']{1,1000})/g;
/** An Authorization header (a command line's, JSON, code), its scheme and its value. */
const AUTHORIZATION =
  /(authorization\\{0,4}["']?[ \t]{0,8}[:=][ \t]{0,8}\\{0,4}["'`]?)((?:bearer|basic|token|digest|apikey|aws4-hmac-sha256)[ \t]{1,8})?([^\r\n"'`\\]+)/gi;
const BEARER = /\b((?:bearer|basic)[ \t]{1,8})([\w.~+/=-]{16,})/gi;

/** A name that says its value is a secret, and the ones that only sound like it (an id, a path, a count, …). */
const SECRET_NAME = /token|secret|passw(?:or)?d|passphrase|api[_-]?key|private[_-]?key/i;
const PASSWORD_NAME = /secret|passw(?:or)?d|passphrase/i;
const NOT_SECRET_NAME =
  /(?:id|arn|name|file|path|url|uri|dir|count|type|limit|length|size|usage|budget|version|ttl|expir\w{0,12})$/i;
const PLURAL_NAME = /(?:token|secret)s$/i;

/** `NAME=`, `name: `, `"name": ` before a value. */
const ASSIGNMENT =
  /(?<![\w.-])([\w.-]{1,200})\\{0,8}["']?([ \t]{0,8})(:=|=(?![=>~])|:(?![:=/]))([ \t]{0,8})/g;
/** `--password ` before a value, and `aws configure set aws_secret_access_key `. */
const FLAG =
  /(?<![\w-])(?:--(?:[\w-]{0,60}-)?(?:token|secret|password|passwd|passphrase|api-?key|private-?key)|aws_secret_access_key|aws_session_token)[ \t]{1,8}(?=[^\s=:-])/gi;

/** One part of a value as a shell or JSON writes it (sticky): quoted (also `\"…\"` inside a JSON string) or bare. */
const ESCAPED_QUOTED = /\\+["'][^"'\\\n]*(?:\\+["'])?/y;
const QUOTED =
  /"[^"\\\n]*(?:\\.[^"\\\n]*)*"?|'[^'\\\n]*(?:\\.[^'\\\n]*)*'?|`[^`\\\n]*(?:\\.[^`\\\n]*)*`?/y;
/** A comma ends it only before another `name:` / `name=`. */
const BARE =
  /(?:[^\s"'`\\;&|<>(),]|\\(?![nrt"'\\])|,(?![ \t]{0,8}["']?[\w.-]{0,60}["']?[ \t]{0,8}[:=]))+/y;
const STRING_PREFIX = /^[a-z]{1,2}$/i;

/** `$NAME`, `${NAME}`, `$(command)`, `${{ secrets.NAME }}`, `<placeholder>`: where the secret is, not the secret. */
const REFERENCE =
  /^(?:\$|(?:\$\w+|\$\{[\w.[\]()@*#!]+(?::?[-?+=])?\})(?:@.*)?|\$\(.*|\$\{\{.*|\{\{.*|<[^>]*>?|%\w+%)$/s;
const LITERAL =
  /^(?:true|false|null|none|nil|undefined|string|str|number|bool|boolean|bytes|any|unknown|never|void|\*+|x+|\.{2,}|…)[\]})!?.,]*$/i;
const SHORT_NUMBER = /^\d{1,9}$/;
const IDENTIFIER_PATH = /^[A-Za-z_$][A-Za-z_$]*(?:\??\.[A-Za-z_$][A-Za-z_$]*)*$/;
const LINE_END = /^[ \t]*[;,]?[ \t]*(?:\\[nr]|[\r\n]|$)/;
const LINE_END_WINDOW = 12;
const CLOSING_QUOTE = /^\\*["'`](?:[\s)\]},;:.\\]|$)/;
/** A longer bare value is never taken for harmless. */
const BARE_HARMLESS_MAX = 500;
const RANDOM_MIN_LENGTH = 8;
const SENTENCE_WORDS = 3;

const looksRandom = (value: string): boolean =>
  value.length >= RANDOM_MIN_LENGTH && /\d/.test(value) && /[A-Za-z]/.test(value);

export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name) && !NOT_SECRET_NAME.test(name);
}

/** How a value stands after its name. */
interface ValueContext {
  name: string;
  quoted: boolean;
  /** `NAME=value` with nothing between, as a shell takes it (code and prose have spaces). */
  tight: boolean;
  /** Nothing but the line's end follows it. */
  last: boolean;
}

/** The value of a secret name that is clearly no secret: empty, a reference, a type, a number, a sentence, code. */
function isHarmless(value: string, { name, quoted, tight, last }: ValueContext): boolean {
  // Never read again from its middle: a long run of such names would make the scan quadratic
  if (!quoted && value.length > BARE_HARMLESS_MAX) return false;
  if (!value.trim() || value.startsWith(REDACTED)) return true;
  if (REFERENCE.test(value) || LITERAL.test(value)) return true;
  const password = PASSWORD_NAME.test(name);
  if (!password && SHORT_NUMBER.test(value)) return true;
  if (PLURAL_NAME.test(name) && !looksRandom(value)) return true;
  if (quoted)
    return !password && value.trim().split(/\s+/, SENTENCE_WORDS).length >= SENTENCE_WORDS;
  // Code: `token = config.token`, `apiKey=apiKey`
  if (IDENTIFIER_PATH.test(value) && SECRET_NAME.test(value) && (!password || value.includes('.')))
    return true;
  if (tight || looksRandom(value)) return false;
  return !(password && /\w/.test(value) && (last || /\d/.test(value)));
}

/** A value read from `start`: where it ends, its text without quotes, whether it began with a quote. */
interface ReadValue {
  end: number;
  value: string;
  quoted: boolean;
}

/** The value at `start`, as a shell joins it: quoted and bare parts with nothing between them. */
function readValue(text: string, start: number): ReadValue {
  let end = start;
  let value = '';
  let quoted = false;
  for (;;) {
    ESCAPED_QUOTED.lastIndex = QUOTED.lastIndex = BARE.lastIndex = end;
    const quote = ESCAPED_QUOTED.exec(text) ?? QUOTED.exec(text);
    // After a quoted part a comma is the next field of a JSON object, never a part of the value
    if (!quote && quoted && /[,}\]:]/.test(text.charAt(end))) break;
    // `"TOKEN=abc" next`: the quote closes the text around the assignment, it opens no part of the value
    if (
      quote &&
      end > start &&
      !quoted &&
      CLOSING_QUOTE.test(text.slice(end, end + LINE_END_WINDOW))
    )
      break;
    const part = quote ?? BARE.exec(text);
    if (!part) break;
    // A Python string's prefix (f"…", rb"…") is no value of its own
    if (quote && (end === start || STRING_PREFIX.test(value))) {
      quoted = true;
      value = '';
    }
    value += quote ? part[0].replace(/^\\*["'`]|\\*["'`]$/g, '') : part[0];
    end += part[0].length;
  }
  return { end, value, quoted };
}

/** Every value after a match of `before` that is a secret by its name, replaced (the quotes with it). */
function maskAfter(
  text: string,
  before: RegExp,
  context: (match: RegExpExecArray) => Pick<ValueContext, 'name' | 'tight'> | null
): string {
  let result = '';
  let copied = 0;
  before.lastIndex = 0;
  for (let match = before.exec(text); match; match = before.exec(text)) {
    const found = context(match);
    if (!found) continue;
    const start = match.index + match[0].length;
    const { end, value, quoted } = readValue(text, start);
    // `token=getToken(…)`: a call, no value
    const call = !quoted && value.length <= BARE_HARMLESS_MAX && text.charAt(end) === '(';
    const last = LINE_END.test(text.slice(end, end + LINE_END_WINDOW));
    if (end === start || call || isHarmless(value, { ...found, quoted, last })) continue;
    const quote = /^\\*["'`]/.exec(text.slice(start, start + 8))?.[0] ?? '';
    result += `${text.slice(copied, start)}${quote}${REDACTED}${quote}`;
    copied = end;
    before.lastIndex = end;
  }
  return result + text.slice(copied);
}

const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
/** A whole key is at most this long (line numbers and indentation included). */
const PEM_MAX_CHARS = 20_000;
/** Between two lines of a key: a line end, indentation, a line number, a quote. */
const PEM_GAP_MAX = 16;
/** A shorter run of key characters is a word or a line number (a key's own last line may be that short too). */
const PEM_RUN_MIN = 16;
/** Short runs between two long ones: a line number, a key's short last line and its number. */
const PEM_SHORT_RUNS = 3;
const KEY_CHAR = /[A-Za-z0-9+/=]/;

/** The run at `start`..`end` is a line of its own after `edge` (not a line number: the line goes on after that). */
const isWholeLine = (text: string, edge: number, start: number, end: number): boolean =>
  /\n[ \t]*$/.test(text.slice(edge, start)) && /^(?:[\r\n]|$)/.test(text.slice(end, end + 1));

/** How far key lines reach from `from` (`step` 1: on, -1: back): the last key character's edge. */
function keyExtent(text: string, from: number, step: 1 | -1, limit: number): number {
  const inside = (index: number): boolean => (step > 0 ? index < limit : index > limit);
  const at = (index: number): string => text.charAt(step > 0 ? index : index - 1);
  let edge = from;
  let index = from;
  let shortRuns = 0;
  for (;;) {
    for (let gap = 0; inside(index) && !KEY_CHAR.test(at(index)); index += step)
      if (++gap > PEM_GAP_MAX) return edge;
    const start = index;
    while (inside(index) && KEY_CHAR.test(at(index))) index += step;
    const run = Math.abs(index - start);
    if (!run) return edge;
    if (run >= PEM_RUN_MIN) {
      edge = index;
      shortRuns = 0;
    } else if (step > 0 && edge > from && isWholeLine(text, edge, start, index)) {
      // The key's last line may be short
      return index;
    } else if (++shortRuns > PEM_SHORT_RUNS) return edge;
  }
}

/** Private keys: whole ones, and the lines of one whose begin or end line is not there (`head`, `tail`, a cut). */
function maskPrivateKeys(text: string): string {
  let result = '';
  let copied = 0;
  const next = (pattern: RegExp, from: number): RegExpExecArray | null => {
    pattern.lastIndex = from;
    return pattern.exec(text);
  };
  let begin = next(PEM_BEGIN, 0);
  let end = next(PEM_END, 0);
  while (begin || end) {
    let from: number;
    let to: number;
    const beginEnd = begin ? begin.index + begin[0].length : Infinity;
    if (begin && (!end || begin.index < end.index)) {
      from = begin.index;
      const whole = end && end.index - beginEnd <= PEM_MAX_CHARS;
      to = whole && end ? end.index + end[0].length : keyExtent(text, beginEnd, 1, text.length);
    } else {
      const last = end as RegExpExecArray;
      from = keyExtent(text, last.index, -1, Math.max(copied, last.index - PEM_MAX_CHARS));
      to = last.index + last[0].length;
    }
    result += `${text.slice(copied, from)}${REDACTED}`;
    copied = to;
    if (begin && begin.index < to) begin = next(PEM_BEGIN, to);
    if (end && end.index < to) end = next(PEM_END, to);
  }
  return result + text.slice(copied);
}

/** `text` with its secrets replaced: `values` (the process's own), then what looks like one. */
export function maskSecrets(text: string, values: readonly string[] = []): string {
  let masked = maskPrivateKeys(scrub(text, values)[0]);
  for (const pattern of TOKENS) masked = masked.replace(pattern, REDACTED);
  masked = masked
    .replace(URL_PASSWORD, (whole, before: string, password: string) =>
      password.startsWith(REDACTED) || REFERENCE.test(password) ? whole : `${before}${REDACTED}`
    )
    .replace(USER_PASSWORD, (whole, before: string, password: string) =>
      password.startsWith(REDACTED) || REFERENCE.test(password) || SHORT_NUMBER.test(password)
        ? whole
        : `${before}${REDACTED}`
    )
    .replace(AUTHORIZATION, (whole, before: string, scheme: string | undefined, value: string) =>
      value.startsWith(REDACTED) ||
      REFERENCE.test(value.trim()) ||
      LITERAL.test(value.trim().split(/\s/, 1)[0]) ||
      !(scheme ? value.trim() : looksRandom(value))
        ? whole
        : `${before}${scheme ?? ''}${REDACTED}`
    )
    .replace(BEARER, (whole, before: string, value: string) =>
      looksRandom(value) ? `${before}${REDACTED}` : whole
    );
  masked = maskAfter(masked, ASSIGNMENT, ({ 1: name, 2: space, 3: sign, 4: after, index, input }) =>
    // `arn:aws:secretsmanager:…:secret:name`: parts of an ARN, no names
    isSecretName(name) && !(sign === ':' && input.charAt(index - 1) === ':')
      ? { name, tight: sign === '=' && !space && !after }
      : null
  );
  return maskAfter(masked, FLAG, ([flag]) => ({ name: flag.trim(), tight: flag.startsWith('--') }));
}

/** The value of a field `name` (a tool's structured input): the whole of it when the name says it is a secret. */
export function isSecretField(name: string, value: string): boolean {
  return isSecretName(name) && !isHarmless(value, { name, quoted: true, tight: true, last: true });
}
