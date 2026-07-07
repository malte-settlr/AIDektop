'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { streamChat, buildSystem } = require('../web/shared/claude-core');

function sseResponse(events, { status = 200 } = {}) {
  const payload = events
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join('');
  const encoder = new TextEncoder();
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ error: { message: 'invalid x-api-key' } }),
    body: new ReadableStream({
      start(controller) {
        // enqueue in two chunks split mid-event to exercise buffering
        const bytes = encoder.encode(payload);
        const mid = Math.floor(bytes.length / 2);
        controller.enqueue(bytes.slice(0, mid));
        controller.enqueue(bytes.slice(mid));
        controller.close();
      },
    }),
  };
}

test('streams text deltas and resolves with the full message', async () => {
  global.fetch = async () =>
    sseResponse([
      { type: 'message_start', message: {} },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: ', ' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'world!' } },
      { type: 'message_stop' },
    ]);
  const deltas = [];
  const full = await streamChat({
    apiKey: 'k',
    model: 'claude-sonnet-5',
    messages: [{ role: 'user', content: 'hi' }],
    onDelta: (t) => deltas.push(t),
  });
  assert.equal(full, 'Hello, world!');
  assert.deepEqual(deltas, ['Hello', ', ', 'world!']);
});

test('throws a readable error on HTTP failure', async () => {
  global.fetch = async () => sseResponse([], { status: 401 });
  await assert.rejects(
    streamChat({ apiKey: 'bad', model: 'm', messages: [] }),
    /Claude API 401: invalid x-api-key/
  );
});

test('propagates in-stream error events', async () => {
  global.fetch = async () =>
    sseResponse([
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'par' } },
      { type: 'error', error: { message: 'overloaded' } },
    ]);
  await assert.rejects(streamChat({ apiKey: 'k', model: 'm', messages: [] }), /overloaded/);
});

test('buildSystem grounds the assistant in the selected PR', () => {
  const sys = buildSystem({
    repo: 'acme/app',
    number: 7,
    title: 'Add workspace layout',
    branch: 'claude/workspace-abc',
    baseBranch: 'main',
    draft: true,
    author: 'malte',
    claude: { involved: true },
    headShaShort: 'abc123d',
    checks: { state: 'running', passed: 1, failed: 0, running: 1 },
    review: 'none',
    preview: { url: 'https://x.vercel.app', state: 'ready' },
  });
  assert.match(sys, /acme\/app/);
  assert.match(sys, /#7/);
  assert.match(sys, /claude\/workspace-abc → main \(draft\)/);
  assert.match(sys, /Claude Code session/);
  assert.match(sys, /1 passed, 1 running/);
  assert.match(sys, /https:\/\/x\.vercel\.app/);
  assert.match(buildSystem(null), /AI Workspace/);
});
