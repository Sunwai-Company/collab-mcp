// Keeps one watcher running: starts it again when it ends, waiting longer after each quick failure,
// and tells the person when it keeps failing.

const FIRST_WAIT_MS = 5_000;
const MAX_WAIT_MS = 300_000;
/** A watcher that ran this long was fine: the waits start over. */
export const STABLE_MS = 600_000;
/** Quick failures in a row before the person is told (once, until a stable run). */
const ALERT_AT = 5;

export type SuperviseDeps = {
  /** Starts the watcher; resolves with its exit code when it ends. */
  startChild(): Promise<number | null>;
  /** Waits; returns early when `signal` aborts. */
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
  alert(text: string): void;
  signal: AbortSignal;
};

export async function supervise(deps: SuperviseDeps): Promise<void> {
  let failures = 0;
  while (!deps.signal.aborted) {
    const started = deps.now();
    try {
      const code = await deps.startChild();
      if (deps.signal.aborted) return;
      deps.log(`watcher ended (${code === null ? 'no exit code' : `exit ${code}`})`);
    } catch (err) {
      deps.log(`watcher could not start: ${err instanceof Error ? err.message : String(err)}`);
    }
    failures = deps.now() - started >= STABLE_MS ? 0 : failures + 1;
    if (failures === ALERT_AT) deps.alert('collab-watch 一直無法啟動，請看記錄檔');
    const wait = Math.min(FIRST_WAIT_MS * 2 ** Math.max(failures - 1, 0), MAX_WAIT_MS);
    deps.log(`starting it again in ${wait / 1000} s`);
    await deps.sleep(wait);
  }
}
