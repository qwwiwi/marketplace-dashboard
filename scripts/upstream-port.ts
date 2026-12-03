// Brings changes of the upstream repository into this one (guide: docs/upstream-port.md).
//   node scripts/upstream-port.ts compare --repo DIR --from REF --to REF --map FILE [PATH...]
//   node scripts/upstream-port.ts merge   --repo DIR --from REF --to REF --map FILE [PATH...]
// compare: files of this repository that are not just a renamed copy of the upstream ref --from.
// merge:   three-way merge per file: renamed --from (base), this repository, renamed --to.
// The upstream repository is only read. Names to replace live in the local file --map.
// merge works out every file first and checks destinations and contents; only then it writes.
// Nothing this script prints repeats a forbidden name.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, type Stats, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

interface Mapping {
  /** [regular expression, flags, replacement], applied in this order to contents and paths. */
  rules: [string, string, string][];
  /** Regular expressions (case does not matter) that must not be left in a merged file. */
  forbidden: string[];
}

interface UpstreamFile {
  content: Buffer;
  executable: boolean;
  symlink: boolean;
  /** Short blob id: names a file whose path must not be printed. */
  id: string;
}

/** A file of this repository to write (content) or to delete (null), and the line to report. */
interface Step {
  path: string;
  id: string;
  content: Buffer | null;
  executable: boolean;
  report: string;
}

/** The forbidden expressions, set once the mapping is read. */
let forbidden: RegExp[] = [];
const isForbidden = (text: string): boolean => forbidden.some((re) => text.search(re) !== -1);
/** Every line of output goes through here: a forbidden name is never printed. */
const clean = (text: string): string => forbidden.reduce((t, re) => t.replace(re, '[forbidden]'), text);
const say = (line: string): void => console.log(clean(line));

const MIGRATIONS = 'db/migrations/';
const root = fileURLToPath(new URL('..', import.meta.url));

function readJson(file: string): unknown {
  const text = readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${file}: not valid JSON`); // the error of JSON.parse quotes the file
  }
}

/** The error of RegExp quotes the expression: it is named by its place in the mapping instead. */
function expression(pattern: string, flags: string, place: string): RegExp {
  try {
    return new RegExp(pattern, flags);
  } catch {
    throw new Error(`mapping: ${place} is not a valid regular expression`);
  }
}

function readMapping(file: string): Mapping {
  const value = readJson(file) as Partial<Mapping> | null;
  const isRule = (r: unknown): boolean => Array.isArray(r) && r.length === 3 && r.every((v) => typeof v === 'string');
  if (!Array.isArray(value?.rules) || !value.rules.every(isRule) || !Array.isArray(value.forbidden) || !value.forbidden.every((v) => typeof v === 'string')) {
    throw new Error(`${file}: expected {"rules": [[regex, flags, replacement], ...], "forbidden": [regex, ...]}`);
  }
  return { rules: value.rules, forbidden: value.forbidden };
}

function readNumbers(file: string): Map<string, string> {
  const numbers = new Map(Object.entries(readJson(file) as Record<string, string>));
  for (const name of [...numbers.keys(), ...numbers.values()]) {
    if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(name)) throw new Error(`${file}: ${name} is not a migration file name`);
  }
  return numbers;
}

function runGit(dir: string, args: string[]): Buffer {
  return execFileSync('git', ['-C', dir, ...args], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
}

/**
 * Files of one ref under their names here, contents renamed. Binary files stay as they are.
 * Only migrations that exist at this ref are renumbered: at an older ref the same number may
 * belong to another file.
 */
function render(repo: string, ref: string, rules: (text: string) => string, numbers: Map<string, string>): Map<string, UpstreamFile> {
  const git = (args: string[]): Buffer => runGit(repo, args);
  const files = new Map<string, UpstreamFile>();
  const tree = git(['ls-tree', '-r', '-z', ref]).toString('utf8').split('\0');
  const present = new Set(tree.map((line) => line.slice(line.indexOf('\t') + 1)));
  const toNumbers = renumber(new Map([...numbers].filter(([name]) => present.has(MIGRATIONS + name))));
  const rename = (text: string): string => toNumbers(rules(text));
  for (const line of tree) {
    const entry = /^(\d{6}) blob ([0-9a-f]+)\t(.+)$/s.exec(line);
    if (!entry) continue;
    const [, mode = '', id = '', upstreamPath = ''] = entry;
    const path = rename(upstreamPath);
    if (files.has(path)) throw new Error(`two upstream files become ${path}`);
    const raw = git(['cat-file', 'blob', id]);
    files.set(path, { content: raw.includes(0) ? raw : Buffer.from(rename(raw.toString('utf8'))), executable: mode === '100755', symlink: mode === '120000', id: id.slice(0, 12) });
  }
  return files;
}

/** Upstream migration numbers -> numbers here: file names, and bare numbers in comments. */
function renumber(numbers: Map<string, string>): (text: string) => string {
  const stems = new Map([...numbers].map(([from, to]) => [from.slice(0, -4), to.slice(0, -4)]));
  const bare = new Map([...numbers].map(([from, to]) => [from.slice(0, 4), to.slice(0, 4)]));
  return (text) =>
    text.replace(/(?<![0-9A-Za-z_.])(\d{4})(_[a-z0-9_]+)?(?![0-9A-Za-z_])/g, (all: string, number: string, name?: string) =>
      name === undefined ? (bare.get(number) ?? all) : (stems.get(number + name) ?? all),
    );
}

/**
 * The file at a path of this repository; null – there is none. A rule can turn a path into
 * anything: one that leaves the repository, enters .git or goes through a symlink is refused.
 */
function statHere(root: string, path: string): Stats | null {
  const parts = path.split('/');
  if (path.includes('\\') || path.includes('\0') || parts.some((p) => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git')) {
    throw new Error(`destination outside the repository: ${path}`);
  }
  for (let i = 1; i <= parts.length; i += 1) {
    const part = parts.slice(0, i).join('/');
    const stat = lstatSync(join(root, part), { throwIfNoEntry: false });
    if (!stat) return null;
    if (i === parts.length && stat.isFile()) return stat;
    if (i === parts.length || !stat.isDirectory()) throw new Error(`destination ${path}: ${part} is not a ${i === parts.length ? 'regular file' : 'directory'}`);
  }
  return null;
}

/** Lines with a forbidden name; a binary file is one line, 0. */
function forbiddenLines(content: Buffer): number[] {
  const text = content.toString('utf8');
  if (content.includes(0)) return isForbidden(text) ? [0] : [];
  const lines = forbidden.flatMap((re) => [...text.matchAll(re)].map((m) => text.slice(0, m.index).split('\n').length));
  return [...new Set(lines)].sort((a, b) => a - b);
}

/** Paths in scope that git could not bring back: changed, untracked or ignored files. */
function uncommitted(root: string, scope: string[], steps: readonly Step[]): number {
  const list = (args: string[]): string[] => runGit(root, ['--literal-pathspecs', ...args, '--', ...scope]).toString('utf8').split('\0').filter(Boolean);
  const changed = list(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']).length;
  const tracked = new Set(list(['ls-files', '-z']));
  return changed + steps.filter((s) => statHere(root, s.path) && !tracked.has(s.path)).length;
}

function main(): number {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      map: { type: 'string', default: join(root, 'upstream-map.local.json') },
      migrations: { type: 'string', default: join(root, 'scripts', 'upstream-migrations.json') },
      root: { type: 'string', default: root },
      'allow-dirty': { type: 'boolean', default: false },
    },
  });
  const [command, ...scope] = positionals;
  const { repo, from, to } = values;
  if ((command !== 'compare' && command !== 'merge') || !repo || !from || !to) {
    throw new Error('usage: node scripts/upstream-port.ts compare|merge --repo DIR --from REF --to REF [--map FILE] [--allow-dirty] [PATH...]');
  }
  const mapping = readMapping(values.map);
  forbidden = mapping.forbidden.map((f, i) => expression(f, 'gim', `forbidden[${i}]`));
  const rules = mapping.rules.map(([pattern, flags, replacement], i) => ({ re: expression(pattern, flags, `rules[${i}]`), replacement }));
  const rename = (text: string): string => rules.reduce((t, r) => t.replace(r.re, r.replacement), text);
  const inScope = (path: string): boolean => scope.length === 0 || scope.some((s) => path === s || path.startsWith(`${s.replace(/\/$/, '')}/`));
  const here = (path: string): string => join(values.root, path);

  const numbers = readNumbers(values.migrations);
  const base = render(repo, from, rename, numbers);
  if (command === 'compare') {
    for (const [path, file] of [...base].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!inScope(path)) continue;
      if (!statHere(values.root, path)) say(`missing ${path}`);
      else if (!readFileSync(here(path)).equals(file.content)) say(`differs ${path}`);
    }
    return 0;
  }

  const theirs = render(repo, to, rename, numbers);
  // A new upstream migration needs a number of its own here before anything is written.
  const ownNames = new Set(numbers.values());
  for (const path of theirs.keys()) {
    const name = path.slice(MIGRATIONS.length);
    if (path.startsWith(MIGRATIONS) && inScope(path) && !base.has(path) && !ownNames.has(name)) {
      throw new Error(`${name} has no number in ${values.migrations}`);
    }
  }

  const steps: Step[] = [];
  const notes: string[] = [];
  let problems = 0;
  const conflict = (path: string): void => {
    notes.push(`CONFLICT ${path}`);
    problems += 1;
  };
  const tmp = mkdtempSync(join(tmpdir(), 'upstream-port-'));
  try {
    for (const path of [...new Set([...base.keys(), ...theirs.keys()])].sort()) {
      if (!inScope(path)) continue;
      const b = base.get(path);
      const t = theirs.get(path);
      if (b && t && b.content.equals(t.content) && b.executable === t.executable && b.symlink === t.symlink) continue;
      const stat = statHere(values.root, path);
      const ours = stat ? readFileSync(here(path)) : null;
      const oursExecutable = stat !== null && (stat.mode & 0o100) !== 0;
      if (path.startsWith(MIGRATIONS) && ours) {
        // Published here: installations have its checksum in ops.schema_migration.
        if (!t || !ours.equals(t.content)) notes.push(`published ${path}`);
      } else if (b?.symlink || t?.symlink) {
        if (ours || t) conflict(path); // a link is made by hand
      } else if (!t) {
        if (!ours) continue;
        if (b && ours.equals(b.content) && oursExecutable === b.executable) {
          steps.push({ path, id: b.id, content: null, executable: false, report: `deleted ${path}` });
        } else {
          conflict(path); // deleted upstream, changed here
        }
      } else if (!ours) {
        if (b) notes.push(`removed-here ${path}`);
        else steps.push({ path, id: t.id, content: t.content, executable: t.executable, report: `added ${path}` });
      } else {
        // A bit changed here stays; else upstream's comes.
        const executable = b && oursExecutable === b.executable ? t.executable : oursExecutable;
        let content: Buffer = ours;
        let clashes = false;
        if (!ours.equals(t.content) && !b?.content.equals(t.content)) {
          if ([ours, t.content, b?.content].some((c) => c?.includes(0))) {
            if (!b || !ours.equals(b.content)) {
              conflict(path);
              continue;
            }
            content = t.content;
          } else {
            const names = ['ours', 'base', 'theirs'].map((n) => join(tmp, n)) as [string, string, string];
            [ours, b?.content ?? Buffer.alloc(0), t.content].forEach((c, i) => writeFileSync(names[i] as string, c));
            const run = spawnSync('git', ['merge-file', '-p', '--diff3', '-L', 'here', '-L', 'old upstream', '-L', 'new upstream', ...names], { maxBuffer: 1 << 28 });
            if (run.status === null || run.status > 127) throw new Error(`git merge-file failed for ${path}`);
            content = run.stdout;
            clashes = run.status !== 0;
          }
        }
        if (content.equals(ours) && executable === oursExecutable) continue;
        steps.push({ path, id: t.id, content, executable, report: `${clashes ? 'CONFLICT' : 'merged'} ${path}` });
        if (clashes) problems += 1;
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Everything is known, nothing is written yet.
  const refused: string[] = [];
  const written = new Set(steps.filter((s) => s.content).map((s) => s.path));
  for (const s of steps) {
    if (s.content === null) continue;
    for (let d = dirname(s.path); d !== '.'; d = dirname(d)) if (written.has(d)) throw new Error(`destination ${s.path}: ${d} becomes a file`);
    if (isForbidden(s.path)) refused.push(`FORBIDDEN file name, upstream blob ${s.id}`);
    else for (const line of forbiddenLines(s.content)) refused.push(`FORBIDDEN ${s.path}${line > 0 ? `:${line}` : ' (binary)'}`);
  }
  if (refused.length > 0) {
    refused.forEach(say);
    say('nothing was written: add rules for these names to the mapping, or leave the files out of PATH');
    return 1;
  }
  if (!values['allow-dirty']) {
    const n = uncommitted(values.root, scope, steps);
    if (n > 0) throw new Error(`${n} uncommitted files in scope (changed, untracked or ignored): commit them first, or pass --allow-dirty`);
  }

  for (const s of steps) {
    const file = here(s.path);
    if (s.content === null) {
      rmSync(file);
    } else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, s.content);
      const mode = lstatSync(file).mode & 0o777;
      if (((mode & 0o100) !== 0) !== s.executable) chmodSync(file, s.executable ? mode | 0o111 : mode & ~0o111);
    }
  }
  [...steps.map((s) => s.report), ...notes].sort((x, y) => (x.slice(x.indexOf(' ')) < y.slice(y.indexOf(' ')) ? -1 : 1)).forEach(say);
  return problems === 0 ? 0 : 1;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(clean(error instanceof Error ? error.message : String(error)));
  process.exitCode = 2;
}
