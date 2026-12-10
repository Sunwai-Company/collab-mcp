import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pickWorkDir } from '../../src/watch/workdir.js';

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'collab-watch-wd-')));
const root = join(base, 'root');
const repo = join(root, 'repo');
const outside = join(base, 'outside');
for (const d of [root, repo, join(repo, 'pkg'), outside, join(root, 'x')]) {
  mkdirSync(d, { recursive: true });
}
// A directory link inside the root pointing out of it (a junction needs no privilege on Windows).
const link = join(root, 'link-out');
symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');

const policy = (...paths: string[]) => ({ paths, allowPush: false });

describe('pickWorkDir', () => {
  it('no policy → null', () => {
    expect(pickWorkDir(null, [root])).toBeNull();
  });

  it('the root itself or a directory inside it → its real path', () => {
    expect(pickWorkDir(policy(root), [root])).toBe(root);
    expect(pickWorkDir(policy(join(repo, 'pkg')), [root])).toBe(join(repo, 'pkg'));
  });

  it('the first matching entry wins; non-matching entries are skipped', () => {
    expect(pickWorkDir(policy(outside, join(base, 'missing'), repo, root), [root])).toBe(repo);
  });

  it('a path outside every root → null', () => {
    expect(pickWorkDir(policy(outside), [root])).toBeNull();
  });

  it('the drive or filesystem root → null', () => {
    expect(pickWorkDir(policy(parse(root).root), [root])).toBeNull();
  });

  it('a path with a .. segment → null, even when it would land inside the root', () => {
    expect(pickWorkDir(policy(`${root}/../outside`), [root])).toBeNull();
    expect(pickWorkDir(policy(`${root}/../x`), [root])).toBeNull();
    expect(pickWorkDir(policy(`${repo}/../x`), [root])).toBeNull();
  });

  it('a link inside a root that points out of it → null', () => {
    expect(pickWorkDir(policy(link), [root])).toBeNull();
  });

  it('a relative path, a file or a missing path → null', () => {
    expect(pickWorkDir(policy('repo'), [root])).toBeNull();
    expect(pickWorkDir(policy(join(root, 'missing')), [root])).toBeNull();
  });

  it('a sibling whose name starts with the root name is not inside it', () => {
    mkdirSync(`${root}-evil`, { recursive: true });
    expect(pickWorkDir(policy(`${root}-evil`), [root])).toBeNull();
  });

  it.runIf(process.platform === 'win32')('compares case-insensitively on win32', () => {
    expect(pickWorkDir(policy(repo.toUpperCase()), [root.toLowerCase()])).toBe(repo);
  });
});
