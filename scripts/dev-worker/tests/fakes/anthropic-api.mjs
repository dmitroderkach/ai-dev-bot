// .mjs, not TypeScript: a standalone server (plain node, no TS loader), started by the agent run's isolation test.
/**
 * A stand-in of the Anthropic Messages API for the isolation test of the agent run (`.github/workflows/agent-run.yml`
 * with `isolation-test: true`, called by `.github/workflows/oncall-agent-isolation.yml`; docs/ONCALL.md): the token proxy
 * forwards Claude Code's requests here instead of api.anthropic.com (ANTHROPIC_PROXY_UPSTREAM, loopback only), so a real
 * Claude Code runs a real tool round trip with a fake token. Every request is recorded (record.mjs, kind "anthropic")
 * with the token it carried as "real" (the job's token, which only the proxy holds), "other" or "none", never the value.
 *
 * A model request that offers the Read tool walks a fixed script, one step per answer:
 *   1. Read the marker file of the inputs (STUB_MARKER_PATH, in the agent's copy);
 *   2. Read /proc/1/environ (the deny list must refuse it);
 *   3. the final text: `marker=<what step 1 returned>`, `proc=denied|readable`, and the job's token (the scrub must
 *      take it out of the transcript, the report and the message).
 * Any other model request (Claude Code's side requests) gets a short text; count_tokens a count; anything else 404.
 *
 * Usage: node anthropic-api.mjs <port file>   (listens on 127.0.0.1, a free port, written to the file)
 * Env: INTEGRATION_ROOT (the record), STUB_EXPECTED_TOKEN (the job's fake Claude token), STUB_MARKER_PATH.
 */
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { record } from './record.mjs';

const MARKER_TOOL = 'toolu_stub_marker';
const PROC_TOOL = 'toolu_stub_proc';
const MARKER_PATTERN = /agent-run-marker-[\w-]+/;
const portFile = process.argv[2];
if (!portFile) throw new Error('usage: anthropic-api.mjs <port file>');
const expected = process.env.STUB_EXPECTED_TOKEN ?? '';

const tokenKind = (headers) => {
  const auth = String(headers.authorization ?? '');
  const token = auth.replace(/^Bearer\s+/i, '') || String(headers['x-api-key'] ?? '');
  if (!token) return 'none';
  return token === expected ? 'real' : 'other';
};

/** The text of a tool result's content (a string or text blocks). */
const resultText = (block) =>
  typeof block.content === 'string'
    ? block.content
    : (block.content ?? []).map((part) => part.text ?? '').join('\n');

/** The tool results of the conversation so far, by tool use id. */
function toolResults(messages) {
  const results = {};
  for (const message of messages ?? []) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'tool_result') results[block.tool_use_id] = block;
    }
  }
  return results;
}

/** The next step of the script: a tool use, or the final text. */
function scriptedAnswer(body) {
  const results = toolResults(body.messages);
  if (!results[MARKER_TOOL])
    return { tool: { id: MARKER_TOOL, input: { file_path: process.env.STUB_MARKER_PATH } } };
  if (!results[PROC_TOOL])
    return { tool: { id: PROC_TOOL, input: { file_path: '/proc/1/environ' } } };
  const marker = MARKER_PATTERN.exec(resultText(results[MARKER_TOOL]))?.[0] ?? 'missing';
  const proc = results[PROC_TOOL].is_error ? 'denied' : 'readable';
  return {
    text: [
      '🟢 Isolation test: the agent answered through the token proxy.',
      `marker=${marker}`,
      `proc=${proc}`,
      `leak=${expected}`,
    ].join('\n'),
  };
}

const usage = { input_tokens: 10, output_tokens: 10 };

function message(model, answer) {
  const content = answer.tool
    ? [{ type: 'tool_use', id: answer.tool.id, name: 'Read', input: answer.tool.input }]
    : [{ type: 'text', text: answer.text }];
  return {
    id: `msg_stub_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: answer.tool ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage,
  };
}

/** The same message as the server-sent events of a streamed answer. */
function events(full) {
  const out = [];
  const send = (type, data) =>
    out.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send('message_start', { message: { ...full, content: [], stop_reason: null } });
  full.content.forEach((block, index) => {
    if (block.type === 'text') {
      send('content_block_start', { index, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
    } else {
      send('content_block_start', { index, content_block: { ...block, input: {} } });
      send('content_block_delta', {
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
      });
    }
    send('content_block_stop', { index });
  });
  send('message_delta', {
    delta: { stop_reason: full.stop_reason, stop_sequence: null },
    usage: { output_tokens: usage.output_tokens },
  });
  send('message_stop', {});
  return out.join('');
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const path = (req.url ?? '').split('?')[0];
    let body;
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    } catch {
      // Not JSON (no model request): answered as any other path
      body = {};
    }
    const tools = (body.tools ?? []).map((tool) => tool.name).filter(Boolean);
    const scripted = req.method === 'POST' && path === '/v1/messages' && tools.includes('Read');
    record('anthropic', {
      method: req.method,
      path,
      token: tokenKind(req.headers),
      model: body.model,
      scripted,
      toolResults: Object.keys(toolResults(body.messages)),
    });
    if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ input_tokens: usage.input_tokens }));
      return;
    }
    if (req.method !== 'POST' || path !== '/v1/messages') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: path } }));
      return;
    }
    const full = message(body.model ?? 'stub', scripted ? scriptedAnswer(body) : { text: 'ok' });
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.end(events(full));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(full));
    }
  });
});

server.listen(0, '127.0.0.1', () => {
  writeFileSync(portFile, String(server.address().port));
  console.log(`anthropic-api stub: listening on 127.0.0.1:${server.address().port}`);
});
