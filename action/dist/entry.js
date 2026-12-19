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
//   The 900 s timer stays armed across both the wait for response headers and
//   the response body read. It is only cleared after the body-consuming method
//   (res.json() / res.text() / ...) settles, because upstream calls fetch()
//   and then awaits res.json(); clearing on fetch resolution alone would drop
//   the deadline while the body is still streaming in. If the body is never
//   consumed, the unref'ed timer still aborts the request at 900 s while the
//   process is alive, without keeping the process alive by itself.
//
// Note: rebuilding action/dist/index.js with ncc after bumping
// src/kimi/client.ts is the cleaner long-term fix; this tiny entry avoids
// shipping a regenerated 1.8 MB bundle in the fork.

const TIMEOUT_MS = 900_000;
const BODY_METHODS = ['json', 'text', 'arrayBuffer', 'blob', 'bytes', 'formData'];
const originalFetch = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string'
    ? input
    : (input && typeof input.url === 'string' ? input.url : '');
  if (!url.includes('/chat/completions')) {
    return originalFetch(input, init);
  }
  const { signal: _upstream300sSignal, ...rest } = init ?? {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  const clear = () => clearTimeout(timer);
  let res;
  try {
    res = await originalFetch(input, { ...rest, signal: controller.signal });
  } catch (err) {
    clear();
    throw err;
  }
  // Keep the timer armed while the caller reads the body; clear it once the
  // body-consuming method settles (success or failure).
  return new Proxy(res, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (typeof prop === 'string' && BODY_METHODS.includes(prop)) {
        return (...args) => Promise.resolve(value.apply(target, args)).finally(clear);
      }
      return value.bind(target);
    },
  });
};

await import('./index.js');