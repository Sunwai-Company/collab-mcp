// Shared by the mcp tests: fixtures, a recording fake fetch and fake keys (never a literal key).
import { readFileSync } from 'node:fs';

/** A bot key shaped like the real ones, built by concatenation so the repo never holds one. */
export const fakeKey = (c = 'k'): string => `cbk_${c.repeat(40)}`;

/** A real Phase ② response body, captured from the board handlers (see fixtures/). */
export const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));

/** One recorded call: a string body as `body`, a byte body (a PUT to S3) as `bytes`. */
export type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  bytes?: Uint8Array;
};

/**
 * One step of a fake server: a JSON answer, raw bytes (an S3 object), or a thrown error (a network
 * failure).
 */
export type Step =
  { status: number; body?: unknown } | { status: number; bytes: Uint8Array } | { throws: Error };

/** A fake `fetch` answering `steps` in order (or computing each answer) and recording every call. */
export function fakeFetch(steps: Step[] | ((call: Call) => Step)) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      ...(init?.body instanceof Uint8Array ? { bytes: init.body } : {}),
    };
    calls.push(call);
    const step = typeof steps === 'function' ? steps(call) : steps[calls.length - 1];
    if (!step) throw new Error(`fake fetch: no step for call ${calls.length}`);
    if ('throws' in step) throw step.throws;
    if ('bytes' in step) {
      return new Response(step.bytes as Uint8Array<ArrayBuffer>, { status: step.status });
    }
    return new Response(step.body === undefined ? null : JSON.stringify(step.body), {
      status: step.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** A sleep that records the delays and returns at once. */
export function fakeSleep() {
  const delays: number[] = [];
  return { sleep: async (ms: number) => void delays.push(ms), delays };
}
