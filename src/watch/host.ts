// The process glue `collab-watch` wires around the watcher: ticks on a timer that never overlap
// and never reject (an unhandled rejection would end the process), and a log that never shows a
// bot key.

type Log = (line: string) => void;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** An http(s) URL with a query string (which may be a signature or a token). */
const URL_QUERY = /(https?:\/\/[^\s?#]+)\?\S*/g;

/**
 * `log` with every non-empty key in `keys` replaced by `[redacted]`, and the query string of every
 * http(s) URL too (a presigned URL's signature).
 */
export function redacting(keys: string[], log: Log): Log {
  const secrets = keys.filter((k) => k !== '');
  return (line) =>
    log(
      secrets
        .reduce((s, k) => s.split(k).join('[redacted]'), line)
        .replace(URL_QUERY, '$1?[redacted]'),
    );
}

/**
 * A tick for `setInterval`: skipped while the previous one still runs, and a rejection is logged
 * instead of escaping, so the next interval ticks again.
 */
export function serialTicker(tick: () => Promise<void>, log: Log): () => Promise<void> {
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try {
      await tick();
    } catch (err) {
      log(`tick failed: ${messageOf(err)}`);
    } finally {
      busy = false;
    }
  };
}
