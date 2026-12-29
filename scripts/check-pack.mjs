// The gate on what the package ships. Input (stdin): the output of `npm pack --dry-run --json`, an
// array with one entry whose `files` are `{ path }`. Fails (exit 1, every reason on stderr) when a
// path is outside the allowed list, when a required file is missing, or when a `dist/**/*.js`
// file has a line longer than MAX_LINE (minified code). Run from the package folder: the `.js`
// files are read from disk relative to the current directory.
import { readFileSync } from 'node:fs';

const ALLOWED = [
  /^package\.json$/,
  /^README\.md$/,
  /^CHANGELOG\.md$/,
  /^LICENSE$/,
  /^SECURITY\.md$/,
  /^dist\/(?:[\w.-]+\/)*[\w.-]+\.js$/,
  /^dist\/(?:[\w.-]+\/)*[\w.-]+\.js\.map$/,
];
const REQUIRED = ['dist/server.js', 'dist/watch.js', 'dist/server.js.map', 'dist/watch.js.map'];
const MAX_LINE = 500;

const fail = (lines) => {
  for (const line of lines) process.stderr.write(`${line}\n`);
  process.exit(1);
};

let listing;
try {
  listing = JSON.parse(readFileSync(0, 'utf8'));
} catch (err) {
  fail([`check-pack: stdin is not JSON (${err.message})`]);
}
const files = Array.isArray(listing) && listing.length === 1 ? listing[0]?.files : undefined;
if (!Array.isArray(files) || !files.every((f) => typeof f?.path === 'string')) {
  fail(['check-pack: expected the output of `npm pack --dry-run --json` (one package)']);
}

const paths = files.map((f) => f.path.replaceAll('\\', '/'));
const problems = [];
for (const p of paths) {
  if (!ALLOWED.some((re) => re.test(p))) problems.push(`not allowed in the package: ${p}`);
}
for (const p of REQUIRED) {
  if (!paths.includes(p)) problems.push(`missing from the package: ${p}`);
}
for (const p of paths.filter((x) => x.startsWith('dist/') && x.endsWith('.js'))) {
  let text;
  try {
    text = readFileSync(p, 'utf8');
  } catch {
    problems.push(`listed but not on disk: ${p}`);
    continue;
  }
  const n = text.split('\n').findIndex((line) => line.length > MAX_LINE);
  if (n >= 0)
    problems.push(`line ${n + 1} is longer than ${MAX_LINE} characters (minified?): ${p}`);
}

if (problems.length > 0) fail(problems);
process.stdout.write(`ok: ${paths.length} files\n`);
