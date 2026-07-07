'use strict';

const API_URL = 'https://api.anthropic.com/v1/messages';

/**
 * Stream a chat completion from the Claude API (SSE).
 * Calls onDelta(text) for each text chunk and resolves with the full text.
 */
async function streamChat({ apiKey, model, system, messages, maxTokens = 4096, signal, onDelta }) {
  const res = await fetch(API_URL, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      // CORS opt-in so the same module works from the web app; ignored elsewhere
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      stream: true,
      ...(system ? { system } : {}),
      messages,
    }),
  });

  if (!res.ok) {
    let detail = '';
    try {
      detail = (await res.json())?.error?.message || '';
    } catch {
      // non-JSON error body
    }
    throw new Error(`Claude API ${res.status}${detail ? `: ${detail}` : ''}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let full = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buf.indexOf('\n\n')) !== -1) {
      const rawEvent = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      for (const line of rawEvent.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        let evt;
        try {
          evt = JSON.parse(data);
        } catch {
          continue;
        }
        if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
          full += evt.delta.text;
          onDelta?.(evt.delta.text);
        } else if (evt.type === 'error') {
          throw new Error(evt.error?.message || 'Claude stream error');
        }
      }
    }
  }
  return full;
}

function describeChecks(checks) {
  if (!checks || checks.state === 'none') return 'no checks reported';
  const bits = [];
  if (checks.passed) bits.push(`${checks.passed} passed`);
  if (checks.failed) bits.push(`${checks.failed} failed`);
  if (checks.running) bits.push(`${checks.running} running`);
  return `${checks.state} (${bits.join(', ') || '0 checks'})`;
}

/**
 * System prompt for the workspace chat — includes live context for the
 * currently selected project so answers are grounded in what's on screen.
 */
function buildSystem(pr) {
  const base = [
    'You are the built-in assistant of "AI Workspace" (AIDektop), a fullscreen developer cockpit.',
    'The user sees three columns: project tabs with pipeline states on the left, the GitHub pull request plus this chat in the middle, and a live Vercel preview of the deployment on the right.',
    'Help the user plan, review, and debug their projects. Be concise and concrete; use markdown, and fenced code blocks for code.',
  ].join(' ');
  if (!pr) return base;
  return (
    base +
    '\n\nCurrently selected project:\n' +
    `- Repository: ${pr.repo}\n` +
    `- Pull request #${pr.number}: ${pr.title}\n` +
    `- Branch: ${pr.branch} → ${pr.baseBranch}${pr.draft ? ' (draft)' : ''}\n` +
    `- Author: ${pr.author}${pr.claude?.involved ? ' (Claude Code session)' : ''}\n` +
    `- Head commit: ${pr.headShaShort}\n` +
    `- CI: ${describeChecks(pr.checks)}\n` +
    `- Review: ${pr.review}\n` +
    `- Vercel preview: ${pr.preview?.url || `none (${pr.preview?.state || 'none'})`}`
  );
}

/* UMD: CommonJS for the Electron main process, global for the web app */
if (typeof module !== 'undefined' && module.exports) module.exports = { streamChat, buildSystem };
else (typeof window !== 'undefined' ? window : globalThis).ClaudeCore = { streamChat, buildSystem };
