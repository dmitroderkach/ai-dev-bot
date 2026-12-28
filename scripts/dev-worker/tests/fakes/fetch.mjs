// .mjs, not TypeScript: imported by preload.mjs in the lane process under test (plain node, no TS loader).
/**
 * fetch fakes of the integration tests: the Telegram Bot API (and file downloads), GitHub's REST API, Google's APIs
 * (OAuth token, Gemini speech on Vertex AI, Cloud Text-to-Speech, Pub/Sub), Open-Meteo's geocoder (`/timezone`) and the
 * transcript file of an AWS Transcribe job (client-transcribe.mjs). Each call is recorded; answers come from defaults or
 * the scenario's files in $INTEGRATION_ROOT (github.json, google.json, geocoding.json, transcribe.json,
 * telegram-files/<file id>, telegram.json). telegram.json `{ "failures": [{ "method", "text", "status", "times",
 * "retryAfter" }] }` makes Telegram fail a call: the first `times` calls of `method` whose text matches the regex
 * `text` get `status` (502: Telegram unavailable; 429: its flood control, `parameters.retry_after` = `retryAfter`),
 * recorded with `failed: <status>` (another status, e.g. 400, with the rule's `description`: a refusal); `rich: true`:
 * only the calls with a rich message. One of those is checked against the documented types and limits
 * (rich-message.mjs): one Telegram would refuse gets 400. Local addresses (the worker's own token proxy, sockets) go to
 * the real fetch; anything else fails loudly.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TRANSCRIPT_HOST, TRANSCRIPT_PREFIX, transcriptFile } from './client-transcribe.mjs';
import { record } from './record.mjs';
import { richMessageProblem } from './rich-message.mjs';

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const scenarioFile = (name) => {
  const path = join(process.env.INTEGRATION_ROOT ?? '/nonexistent', name);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
};

/** The fields of a request body: JSON, form fields (multipart: files as { file, bytes }) or the raw text. */
async function bodyFields(init) {
  const body = init?.body;
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      return { raw: body.slice(0, 2000) };
    }
  }
  if (body instanceof FormData) {
    const fields = {};
    for (const [name, value] of body.entries()) {
      fields[name] =
        typeof value === 'string'
          ? value
          : { file: value.name, bytes: (await value.arrayBuffer()).byteLength };
    }
    return fields;
  }
  if (body instanceof URLSearchParams) return Object.fromEntries(body.entries());
  return { bytes: body.byteLength ?? body.length ?? null };
}

let messageId = 1000;
/** telegram.json failure rule (its index) → how many calls it has failed so far in this process. */
const failedSoFar = new Map();

/** The canned failure (telegram.json) this call gets, if any: counted once it is given. */
function cannedFailure(method, body) {
  const rules = scenarioFile('telegram.json').failures ?? [];
  for (const [index, rule] of rules.entries()) {
    if (rule.method !== method) continue;
    if (rule.rich && body?.rich_message === undefined) continue;
    if (rule.text && !new RegExp(rule.text).test(String(body?.text ?? body?.caption ?? '')))
      continue;
    const used = failedSoFar.get(index) ?? 0;
    if (used >= (rule.times ?? 1)) continue;
    failedSoFar.set(index, used + 1);
    return rule;
  }
  return null;
}

/** Telegram's answer to a call it fails: flood control (429 with retry_after) or unavailable (5xx). */
function failureAnswer(rule) {
  if (rule.status === 429) {
    return json(
      {
        ok: false,
        error_code: 429,
        description: `Too Many Requests: retry after ${rule.retryAfter ?? 1}`,
        parameters: { retry_after: rule.retryAfter ?? 1 },
      },
      429
    );
  }
  return json(
    { ok: false, error_code: rule.status, description: rule.description ?? 'Bad Gateway' },
    rule.status
  );
}

/** Telegram's refusal of a rich message sent or edited in, if it breaks a documented rule. */
function richRefusal(body) {
  if (body?.rich_message === undefined) return null;
  const problem =
    body.text !== undefined
      ? 'text and rich_message are both given'
      : richMessageProblem(body.rich_message);
  return problem ? { status: 400, description: `Bad Request: ${problem}` } : null;
}

async function telegram(url, init) {
  const fileMatch = /\/file\/bot[^/]+\/(.+)$/.exec(url.pathname);
  if (fileMatch) {
    record('telegram-file', { path: fileMatch[1] });
    const path = join(
      process.env.INTEGRATION_ROOT ?? '',
      'telegram-files',
      fileMatch[1].replace(/\//g, '_')
    );
    return new Response(existsSync(path) ? readFileSync(path) : Buffer.from('golden-file'));
  }
  const method = url.pathname.split('/').pop();
  const body = await bodyFields(init);
  const chat = { id: Number(body?.chat_id ?? 1), type: 'private' };
  const failure = cannedFailure(method, body) ?? richRefusal(body);
  if (failure) {
    record('telegram', { method, body, failed: failure.status });
    return failureAnswer(failure);
  }
  const sends = [
    'sendMessage',
    'sendRichMessage',
    'sendVoice',
    'sendDocument',
    'sendPhoto',
    'sendAudio',
  ];
  // The id a send gets is recorded with it (a scenario presses the buttons of that message)
  const sentId = sends.includes(method) ? ++messageId : undefined;
  record('telegram', { method, body, ...(sentId ? { messageId: sentId } : {}) });
  switch (method) {
    case 'sendMessage':
    case 'sendRichMessage':
    case 'sendVoice':
    case 'sendDocument':
    case 'sendPhoto':
    case 'sendAudio':
      return json({
        ok: true,
        result: { message_id: sentId, chat, date: Math.floor(Date.now() / 1000), text: body?.text },
      });
    case 'editMessageText':
    case 'editMessageReplyMarkup':
    case 'editMessageCaption':
      return json({ ok: true, result: { message_id: Number(body?.message_id ?? 0), chat } });
    case 'getFile':
      return json({
        ok: true,
        result: {
          file_id: body?.file_id,
          file_unique_id: body?.file_id,
          file_size: 11,
          file_path: `files/${body?.file_id}`,
        },
      });
    case 'getMe':
      return json({ ok: true, result: { id: 42, is_bot: true, username: 'golden_bot' } });
    case 'getChat':
      return json({ ok: true, result: chat });
    default:
      return json({ ok: true, result: true });
  }
}

async function github(url, init) {
  const method = init?.method ?? 'GET';
  record('github', { method, path: `${url.pathname}${url.search}` });
  const canned = scenarioFile('github.json')[`${method} ${url.pathname}`];
  if (canned !== undefined) return json(canned.body ?? canned, canned.status ?? 200);
  return method === 'GET' ? json([]) : json({}, 201);
}

async function google(url, init) {
  const method = init?.method ?? 'GET';
  const body = await bodyFields(init);
  record('google', { method, host: url.host, path: url.pathname });
  const canned = scenarioFile('google.json');
  if (url.host === 'oauth2.googleapis.com')
    return json({ access_token: 'golden-google', expires_in: 3600 });
  if (url.pathname.includes(':generateContent')) {
    // google.json: `transcriptStatus` (an HTTP error of every attempt, e.g. 503: Gemini overloaded) or `finishReason`
    // (e.g. MAX_TOKENS: a runaway transcript) send the voice message to the AWS Transcribe fallback
    if (canned.transcriptStatus)
      return json({ error: { code: canned.transcriptStatus } }, canned.transcriptStatus);
    const text = canned.transcript ?? 'golden transcript';
    return json(
      {
        candidates: [
          {
            content: { parts: [{ text }] },
            ...(canned.finishReason ? { finishReason: canned.finishReason } : {}),
          },
        ],
        usageMetadata: {},
      },
      200
    );
  }
  if (url.host === 'texttospeech.googleapis.com') {
    return json({ audioContent: Buffer.from('golden-audio').toString('base64') });
  }
  if (url.host === 'pubsub.googleapis.com') return json({ receivedMessages: [] });
  return json({ golden: 'unhandled google call', body }, 404);
}

/**
 * Open-Meteo's geocoder: geocoding.json { "<language>": [results] } answers a search in that language (the same place
 * keeps its id across languages, as the real one does); any other language finds nothing.
 */
async function geocoding(url) {
  const language = url.searchParams.get('language');
  record('geocoding', { name: url.searchParams.get('name'), language });
  const results = scenarioFile('geocoding.json')[language];
  return json(results ? { results, generationtime_ms: 0.5 } : { generationtime_ms: 0.5 });
}

export function installFetchFake() {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : (input.url ?? String(input)));
    if (url.host === 'api.telegram.org') return telegram(url, init);
    if (url.host === 'api.github.com') return github(url, init);
    if (url.host.endsWith('googleapis.com')) return google(url, init);
    if (url.host === 'geocoding-api.open-meteo.com') return geocoding(url);
    if (url.host === TRANSCRIPT_HOST && url.pathname.startsWith(TRANSCRIPT_PREFIX)) {
      record('transcribe', { op: 'transcript', path: url.pathname });
      return json(transcriptFile());
    }
    if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return real(input, init);
    record('fetch-blocked', { url: url.href });
    throw new TypeError(`integration: network access to ${url.host} is not faked`);
  };
}
