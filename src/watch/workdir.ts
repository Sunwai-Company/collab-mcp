// Where a run may work (spec §7.6.2): the project's RunPolicy names folders, the local config
// names `roots`; a run starts only in a RunPolicy folder that really lies inside a root. Both sides
// are compared as real paths, so a `..` or a link (symlink, junction) cannot lead out of a root.

import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, sep } from 'node:path';

const real = (p: string): string | null => {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
};

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** `child` equals `parent` or lies inside it (both real, absolute paths). */
function within(child: string, parent: string): boolean {
  const c = fold(child);
  const p = fold(parent);
  if (c === p) return true;
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * The real path of the first `policy.paths` entry that is a directory equal to or inside one of
 * `roots`; `null` without a policy, without a match, or for a relative path or one with a `..`
 * segment (refused outright, even when it would land inside a root).
 */
export function pickWorkDir(policy: { paths: string[] } | null, roots: string[]): string | null {
  if (!policy) return null;
  const realRoots = roots.map(real).filter((r): r is string => r !== null && isDir(r));
  for (const p of policy.paths) {
    if (!isAbsolute(p) || p.split(/[\\/]/).includes('..')) continue;
    const rp = real(p);
    if (rp === null || !isDir(rp)) continue;
    if (realRoots.some((r) => within(rp, r))) return rp;
  }
  return null;
}
