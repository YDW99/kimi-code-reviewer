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
//     * enforce a 900 s (15 min) wall-clock timeout across headers and body.
//   All other requests (GitHub API, etc.) pass through to globalThis.fetch.
//
// Note: rebuilding action/dist/index.js with ncc after bumping
// src/kimi/client.ts is the cleaner long-term fix; this tiny entry avoids
// shipping a regenerated 1.8 MB bundle in the fork.

import https from 'node:https';
import { URL } from 'node:url';

const TIMEOUT_MS = 900_000;
const originalFetch = globalThis.fetch;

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
  return fetchViaNodeHttps(url, init);
};

await import('./index.js');
