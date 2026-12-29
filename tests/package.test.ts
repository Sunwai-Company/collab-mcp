// The published package (`@sunwai/collab-mcp`): its manifest, its public docs, what `src` may not
// contain, `scripts/check-pack.mjs` (the gate on the packed file list) and the mirror's workflows.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

type Pkg = {
  name: string;
  license: string;
  private?: boolean;
  bin: Record<string, string>;
  files: string[];
  engines: Record<string, string>;
  publishConfig: unknown;
  repository: { url: string };
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
};
const pkg = JSON.parse(read('package.json')) as Pkg;

describe('package.json', () => {
  it('is the public package', () => {
    expect(pkg.name).toBe('@sunwai/collab-mcp');
    expect(pkg.license).toBe('MIT');
    expect(pkg.private).toBeUndefined();
    expect(pkg.bin).toEqual({
      'collab-mcp': 'dist/server.js',
      'collab-inbox-hook': 'dist/inbox-hook.js',
      'collab-watch': 'dist/watch.js',
      'collab-watch-service': 'dist/service.js',
    });
    expect(pkg.files).toEqual(['dist', 'CHANGELOG.md', 'SECURITY.md']);
    expect(pkg.engines.node).toBe('>=20.3.0');
    expect(pkg.publishConfig).toEqual({ access: 'public', provenance: true });
    expect(pkg.repository.url).toBe('git+https://github.com/Sunwai-Company/collab-mcp.git');
  });

  it('runs nothing at install or publish time', () => {
    const hooks = [
      'preinstall',
      'install',
      'postinstall',
      'prepare',
      'prepublish',
      'prepublishOnly',
    ];
    expect(Object.keys(pkg.scripts).filter((s) => hooks.includes(s))).toEqual([]);
  });

  it('depends on the MCP SDK and zod only', () => {
    expect(Object.keys(pkg.dependencies)).toEqual(['@modelcontextprotocol/sdk', 'zod']);
  });

  it('pins every dependency to an exact version', () => {
    for (const [name, version] of Object.entries(pkg.dependencies)) {
      expect(`${name}@${version}`).toMatch(/@\d+\.\d+\.\d+$/);
    }
  });
});

describe('src', () => {
  const files = readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .map((f) => join('src', f));

  it('has the files this test scans', () => {
    expect(files.map((f) => f.replaceAll('\\', '/'))).toContain('src/server.ts');
    expect(files.map((f) => f.replaceAll('\\', '/'))).toContain('src/watch.ts');
  });

  it('imports no node-notifier', () => {
    const imports = /(?:from|import|require\s*\()\s*['"]node-notifier['"]/;
    expect(files.filter((f) => imports.test(read(f)))).toEqual([]);
  });

  it('has no eval, new Function, vm module or non-literal dynamic import', () => {
    const banned = /\beval\s*\(|new\s+Function\s*\(|from\s+['"]node:vm['"]|\bimport\s*\(\s*[^'"\s]/;
    expect(files.filter((f) => banned.test(read(f)))).toEqual([]);
  });
});

describe('README.md and SECURITY.md', () => {
  const readme = (): string => read('README.md');
  const security = (): string => read('SECURITY.md');

  it('name the vulnerability contact', () => {
    expect(readme()).toContain('devop@sunwai.com');
    expect(security()).toContain('devop@sunwai.com');
  });

  it('README lists every dependency in a table row', () => {
    const rows = readme()
      .split('\n')
      .filter((l) => l.startsWith('|'));
    for (const name of Object.keys(pkg.dependencies)) {
      expect(rows.some((r) => r.includes(`\`${name}\``))).toBe(true);
    }
  });

  it('contain no control character other than tab, CR and LF', () => {
    const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
    expect(control.test(readme())).toBe(false);
    expect(control.test(security())).toBe(false);
  });

  it('README names the key variable rule and how to verify a release', () => {
    expect(readme()).toContain('COLLAB_BOT_KEY_');
    expect(readme()).toContain('npm audit signatures');
  });

  it('README teaches no bad habit', () => {
    const text = readme();
    for (const bad of [
      '| sh',
      '| bash',
      '--header "Authorization',
      'NODE_TLS_REJECT_UNAUTHORIZED',
    ]) {
      expect(text).not.toContain(bad);
    }
    expect(text).not.toMatch(/cbk_[A-Za-z0-9]{8,}/);
  });
});

describe('scripts/check-pack.mjs', () => {
  const SCRIPT = join(ROOT, 'scripts', 'check-pack.mjs');
  const ALLOWED = [
    'package.json',
    'README.md',
    'LICENSE',
    'SECURITY.md',
    'dist/server.js',
    'dist/server.js.map',
    'dist/watch.js',
    'dist/watch.js.map',
    'dist/watch/loop.js',
    'dist/watch/loop.js.map',
  ];
  let cwd = '';

  // The script reads the listed `dist/*.js` from disk (the minified check), so it runs in a fixture
  // folder holding small readable files instead of depending on a build.
  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), 'check-pack-'));
    for (const p of ALLOWED.filter((f) => f.endsWith('.js'))) {
      mkdirSync(dirname(join(cwd, p)), { recursive: true });
      writeFileSync(join(cwd, p), 'export const a = 1;\n');
    }
    mkdirSync(join(cwd, 'min', 'dist'), { recursive: true });
    writeFileSync(join(cwd, 'min', 'dist', 'server.js'), `const a=${'1+'.repeat(300)}1;\n`);
    writeFileSync(join(cwd, 'min', 'dist', 'watch.js'), 'export const a = 1;\n');
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  const run = (paths: string[], dir = cwd) =>
    spawnSync(process.execPath, [SCRIPT], {
      cwd: dir,
      input: JSON.stringify([
        { name: '@sunwai/collab-mcp', files: paths.map((path) => ({ path })) },
      ]),
      encoding: 'utf8',
    });

  it('exits 0 for the allowed list and prints the count', () => {
    const r = run(ALLOWED);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`ok: ${ALLOWED.length} files`);
  });

  it('exits 1 for a TypeScript source', () => {
    const r = run([...ALLOWED, 'src/server.ts']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('src/server.ts');
  });

  it('exits 1 for a test file', () => {
    const r = run([...ALLOWED, 'tests/x.test.ts']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('tests/x.test.ts');
  });

  it('exits 1 when dist/watch.js is missing', () => {
    const r = run(ALLOWED.filter((p) => p !== 'dist/watch.js'));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('dist/watch.js');
  });

  it('exits 1 for a minified dist file', () => {
    const r = run(
      [
        'package.json',
        'dist/server.js',
        'dist/server.js.map',
        'dist/watch.js',
        'dist/watch.js.map',
      ],
      join(cwd, 'min'),
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('dist/server.js');
  });

  it('exits 1 for input that is not a pack listing', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { cwd, input: '{}', encoding: 'utf8' });
    expect(r.status).toBe(1);
  });
});

describe('the mirror workflows (.github/workflows)', () => {
  const WF = ['ci.yml', 'publish.yml'];
  const wf = (name: string): string => read(join('.github', 'workflows', name));

  /** The text of each job under `jobs:` (two-space job keys), by job id. */
  const jobsOf = (text: string): Record<string, string> => {
    const body = text.slice(text.indexOf('\njobs:\n') + 7);
    const parts = body.split(/^ {2}(?=[\w-]+:\s*$)/m).filter((p) => p.trim() !== '');
    return Object.fromEntries(parts.map((p) => [p.slice(0, p.indexOf(':')), p]));
  };

  it('pin every action to a full commit SHA', () => {
    for (const name of WF) {
      const uses = wf(name).match(/^\s*-?\s*uses:.*$/gm) ?? [];
      expect(uses.length).toBeGreaterThan(0);
      for (const u of uses) expect(u).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d/);
    }
  });

  it('pin npm to an exact version', () => {
    for (const name of WF) {
      const text = wf(name);
      for (const line of text.match(/npm install -g .*/g) ?? []) {
        expect(line).toMatch(/npm@(\d+\.\d+\.\d+|\$NPM_VERSION)"?$/);
      }
      if (text.includes('$NPM_VERSION')) expect(text).toMatch(/NPM_VERSION: \d+\.\d+\.\d+\n/);
    }
  });

  it('publish.yml: only the publish job holds the OIDC token, and it runs no dev tooling', () => {
    const text = wf('publish.yml');
    expect(text).toMatch(/^permissions:\n {2}contents: read\n/m);
    const jobs = jobsOf(text);
    expect(Object.keys(jobs)).toEqual(['build', 'publish', 'release']);

    expect(jobs.build).toContain('contents: read');
    expect(jobs.build).not.toContain('id-token');
    expect(jobs.build).not.toContain('npm publish');

    const publish = jobs.publish!;
    expect(publish).toContain('needs: build');
    expect(publish).toContain('environment: npm-publish');
    expect(publish).toMatch(/id-token: write/);
    expect(publish).toMatch(/contents: read/);
    expect(publish).not.toMatch(/contents: write|actions\/checkout|pnpm|NODE_AUTH_TOKEN/);
    expect(publish).toContain('sha256sum -c SHA256SUMS');
    expect(publish).toContain('npm publish "./$TGZ" --access public --provenance');

    const release = jobs.release!;
    expect(release).toContain('contents: write');
    expect(release).not.toContain('id-token');
    expect(release).toContain('gh release upload');
    expect(text.match(/^\s+id-token:/gm)).toHaveLength(1);
  });
});
