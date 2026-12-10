// The package's own version, for the watcher's heartbeat. Read from the `package.json` one folder
// up from this module (`dist/` in the installed package, `src/` in the repo): the only file of its
// own the package reads besides the watcher's config and state.

import { readFileSync } from 'node:fs';

/** The server's bound on `version` (`^[0-9A-Za-z.+-]{1,32}$`). */
const MAX_LENGTH = 32;

/** `version` from the package's `package.json`, cut to 32 characters; `'0.0.0'` when unreadable. */
export function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    const v = pkg.version;
    return typeof v === 'string' && v !== '' ? v.slice(0, MAX_LENGTH) : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
