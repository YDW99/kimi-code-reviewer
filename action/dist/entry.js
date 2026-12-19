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
//   globalThis.fetch for the chat/completions request only: drop upstream's
//   300 s signal and enforce a 900 s (15 min) timeout instead. All other
//   requests (GitHub API, etc.) pass through untouched.
//
// Note: rebuilding action/dist/index.js with ncc after bumping
// src/kimi/client.ts is the cleaner long-term fix; this tiny entry avoids
// shipping a regenerated 1.8 MB bundle in the fork.

const TIMEOUT_MS = 900_000;
const originalFetch = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const url = typeof input === 'string'
    ? input
    : (input && typeof input.url === 'string' ? input.url : '');
  if (!url.includes('/chat/completions')) {
    return originalFetch(input, init);
  }
  const { signal: _upstream300sSignal, ...rest } = init ?? {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  return originalFetch(input, { ...rest, signal: controller.signal })
    .finally(() => clearTimeout(timer));
};

await import('./index.js');
