// Regalia fork entry point (YDW99/kimi-code-reviewer), based on upstream
// howardpen9/kimi-code-reviewer@460ade8bd46be58626af4e6242295742b27c86b9.
//
// Why this wrapper exists:
//   Upstream hard-codes a 300 s AbortController timeout in KimiClient
//   (src/kimi/client.ts: `config.timeout ?? 300_000`), and the published
//   bundle action/dist/index.js carries the same constant. On YDW99/Regalia
//   PR #84 the 47,996-prompt-token review request was aborted at 300 s right
//   as Moonshot finished, so no review was posted.
//
// What it does:
//   Before loading the unchanged upstream bundle (./index.js), wrap
//   globalThis.fetch for the chat/completions request only:
//     * drop upstream's 300 s AbortController signal;
//     * send the request with node:https instead of Node's global fetch
//       (undici), whose default headersTimeout is 300 s and produced
//       "Review failed: fetch failed" at ~5 min on Regalia PR #103;
//     * replace upstream's fixed max_tokens=16384 with a Kimi K3.1 Pro
//       configuration: default reasoning_effort=high and
//       max_completion_tokens=131072 (the API default). Both are configurable
//       through action inputs so the workflow can select low/high/max without
//       changing the pin. Invalid values fail safe to the defaults as K3.1 Pro
//       always thinks and a small completion budget truncates the JSON answer
//       (PR #103: "Failed to parse Kimi response as JSON", exactly 16,384
//       output tokens);
//     * enforce a 1500 s (25 min) client wall-clock timeout across headers and
//       body. Note: Moonshot's non-streaming server timeout is 900 s; this
//       client cap cannot extend it.
//   All other requests (GitHub API, etc.) pass through to globalThis.fetch.
//
// Note: rebuilding action/dist/index.js with ncc after bumping
// src/kimi/client.ts is the cleaner long-term fix; this tiny entry avoids
// shipping a regenerated 1.8 MB bundle in the fork.

import https from 'node:https';
import { URL } from 'node:url';

const TIMEOUT_MS = 1_500_000;
const ALLOWED_EFFORTS = new Set(['low', 'high', 'max']);
const DEFAULT_EFFORT = 'high';
const DEFAULT_MAX_COMPLETION_TOKENS = 131072;
const MIN_MAX_COMPLETION_TOKENS = 65536;
const MAX_MAX_COMPLETION_TOKENS = 1048576;
const originalFetch = globalThis.fetch;

function warn(message) {
  // GitHub Actions parses ::warning:: workflow commands from stdout.
  console.warn(`::warning title=Kimi reviewer configuration::${message}`);
}

function readEnv(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

function resolveReasoningEffort() {
  const raw = readEnv('INPUT_REASONING_EFFORT', 'KIMI_REASONING_EFFORT').toLowerCase();
  if (!raw) return DEFAULT_EFFORT;
  if (ALLOWED_EFFORTS.has(raw)) return raw;
  warn(`Invalid reasoning_effort "${raw}"; expected low, high, or max. Falling back to ${DEFAULT_EFFORT}.`);
  return DEFAULT_EFFORT;
}

function resolveMaxCompletionTokens() {
  const raw = readEnv('INPUT_MAX_COMPLETION_TOKENS', 'KIMI_MAX_COMPLETION_TOKENS');
  if (!raw) return DEFAULT_MAX_COMPLETION_TOKENS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_MAX_COMPLETION_TOKENS || value > MAX_MAX_COMPLETION_TOKENS) {
    warn(
      `Invalid max_completion_tokens "${raw}"; expected an integer in ` +
      `${MIN_MAX_COMPLETION_TOKENS}..${MAX_MAX_COMPLETION_TOKENS}. Falling back to ${DEFAULT_MAX_COMPLETION_TOKENS}.`
    );
    return DEFAULT_MAX_COMPLETION_TOKENS;
  }
  return value;
}

const REASONING_EFFORT = resolveReasoningEffort();
const MAX_COMPLETION_TOKENS = resolveMaxCompletionTokens();

function patchChatRequest(init = {}) {
  if (typeof init.body !== 'string') return init;
  let payload;
  try {
    payload = JSON.parse(init.body);
  } catch {
    return init;
  }
  if (!payload || typeof payload !== 'object') return init;
  delete payload.max_tokens;
  payload.max_completion_tokens = MAX_COMPLETION_TOKENS;
  payload.reasoning_effort = REASONING_EFFORT;
  return { ...init, body: JSON.stringify(payload) };
}

function fetchViaNodeHttps(url, init = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const method = init.method || 'GET';
    const headers = { ...(init.headers || {}) };
    const body = init.body;
    if (body != null && headers['Content-Length'] === undefined && headers['content-length'] === undefined) {
      headers['Content-Length'] = Buffer.byteLength(typeof body === 'string' ? body : Buffer.from(body));
    }
    let settled = false;
    let timer;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    const req = https.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          finish(resolve, {
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            statusText: res.statusMessage || '',
            headers: res.headers,
            text: () => Promise.resolve(text),
            json: () => Promise.resolve(JSON.parse(text)),
          });
        });
        res.on('error', (err) => finish(reject, err));
      },
    );
    timer = setTimeout(() => {
      req.destroy(new Error(`Kimi API request timed out after ${TIMEOUT_MS} ms`));
    }, TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    req.on('error', (err) => finish(reject, err));
    if (body != null) req.write(body);
    req.end();
  });
}

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string'
    ? input
    : (input && typeof input.url === 'string' ? input.url : '');
  if (!url.includes('/chat/completions')) {
    return originalFetch(input, init);
  }
  return fetchViaNodeHttps(url, patchChatRequest(init));
};

await import('./index.js');
