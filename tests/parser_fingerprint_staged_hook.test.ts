import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const GENERATOR = 'parser-fingerprint.mjs';

// The git hook environment names the real index; a fixture repo must never reach it.
const ENV = { ...process.env };
for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE']) delete ENV[key];

function git(dir: string, args: string[]): void {
  execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-C', dir, ...args], {
    env: ENV,
    stdio: 'ignore',
  });
}

// A temp repo with a copy of src/ and the scripts they import, so both read their own tree.
function fixture(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'parser-fp-hook-'));
  cpSync(path.join(REPO, 'src'), path.join(dir, 'src'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts'));
  for (const name of [GENERATOR, 'is-main-module.mjs']) {
    copyFileSync(path.join(REPO, 'scripts', name), path.join(dir, 'scripts', name));
  }
  git(dir, ['init', '-q']);
  baseline(dir);
  return dir;
}

// Commits the copied tree without hooks, so git diff --cached lists only the edits a row stages.
function baseline(dir: string): void {
  git(dir, ['add', '-A']);
  const tree = execFileSync('git', ['-C', dir, 'write-tree'], { env: ENV, encoding: 'utf8' }).trim();
  const who = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false'];
  const commit = execFileSync('git', ['-C', dir, ...who, 'commit-tree', tree, '-m', 'baseline'], {
    env: ENV,
    encoding: 'utf8',
  }).trim();
  git(dir, ['update-ref', 'HEAD', commit]);
}

function runHook(dir: string) {
  return spawnSync(process.execPath, [path.join(dir, 'scripts', GENERATOR), '--check-staged'], { cwd: dir, encoding: 'utf8', env: ENV });
}

// util.ts is hashed into the parser fingerprint, so editing it makes the checked-in digest stale.
function editUtil(dir: string): void {
  appendFileSync(path.join(dir, 'src', 'util.ts'), '\n// fixture edit\n');
}

function withFixture(body: (dir: string) => void): void {
  const dir = fixture();
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

describe('parser fingerprint gate at commit time', () => {
  it('refuses a staged parser source whose digest is not staged', () => {
    withFixture((dir) => {
      editUtil(dir);
      git(dir, ['add', 'src/util.ts']);
      const run = runHook(dir);
      expect(run.status, 'the hook exit status').toBe(1);
      expect(run.stderr, 'the refusal names the digest left out of the commit').toContain('src/parser_fingerprint.ts');
    });
  });

  // Provenance: HAND-DERIVED: the staged digest is generated before util.ts changes again, so it is stale.
  it('refuses a stale digest that is staged with its source', () => {
    withFixture((dir) => {
      editUtil(dir);
      execFileSync(process.execPath, [path.join(dir, 'scripts', GENERATOR)], { cwd: dir, env: ENV, stdio: 'ignore' });
      git(dir, ['add', 'src/parser_fingerprint.ts']);
      editUtil(dir);
      git(dir, ['add', 'src/util.ts']);
      const run = runHook(dir);
      expect(run.status, 'the hook exit status').toBe(1);
      expect(run.stdout + run.stderr, 'the generator reports the stale digest').toContain(
        'src/parser_fingerprint.ts is stale',
      );
    });
  });

  it('accepts a regenerated digest staged with its source', () => {
    withFixture((dir) => {
      editUtil(dir);
      execFileSync(process.execPath, [path.join(dir, 'scripts', GENERATOR)], { cwd: dir, env: ENV, stdio: 'ignore' });
      git(dir, ['add', 'src/util.ts', 'src/parser_fingerprint.ts']);
      const run = runHook(dir);
      expect(run.status, run.stdout + run.stderr).toBe(0);
    });
  });

  it('runs no check when no fingerprinted source is staged', () => {
    withFixture((dir) => {
      writeFileSync(path.join(dir, 'notes.txt'), 'unrelated\n');
      git(dir, ['add', 'notes.txt']);
      const run = runHook(dir);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout + run.stderr, 'no generator output').not.toContain('fingerprint');
    });
  });

  // Provenance: HAND-DERIVED: the staged digest predates the staged util.ts edit, so it is stale.
  it('refuses a stale digest staged while the working tree holds a fresh one', () => {
    withFixture((dir) => {
      editUtil(dir);
      execFileSync(process.execPath, [path.join(dir, 'scripts', GENERATOR)], { cwd: dir, env: ENV, stdio: 'ignore' });
      git(dir, ['add', 'src/parser_fingerprint.ts']);
      editUtil(dir);
      git(dir, ['add', 'src/util.ts']);
      execFileSync(process.execPath, [path.join(dir, 'scripts', GENERATOR)], { cwd: dir, env: ENV, stdio: 'ignore' });
      const run = runHook(dir);
      expect(run.status, 'the hook judges the staged digest, not the regenerated copy').toBe(1);
      expect(run.stdout + run.stderr, 'the refusal names the stale digest').toContain(
        'src/parser_fingerprint.ts is stale',
      );
    });
  });

  // Provenance: HAND-DERIVED: the staged digest matches the staged util.ts; the later edit stays unstaged.
  it('accepts a fresh digest staged while the working tree holds an unstaged stale edit', () => {
    withFixture((dir) => {
      editUtil(dir);
      execFileSync(process.execPath, [path.join(dir, 'scripts', GENERATOR)], { cwd: dir, env: ENV, stdio: 'ignore' });
      git(dir, ['add', 'src/util.ts', 'src/parser_fingerprint.ts']);
      editUtil(dir);
      const run = runHook(dir);
      expect(run.status, run.stdout + run.stderr).toBe(0);
    });
  });

  // Provenance: HAND-DERIVED: the generator gains one digest source (src/db.ts) while the checked-in digest predates it.
  it('refuses a staged generator whose source set moved without a regenerated digest', () => {
    withFixture((dir) => {
      const script = path.join(dir, 'scripts', GENERATOR);
      const text = readFileSync(script, 'utf8');
      writeFileSync(script, text.replace("path.join(ROOT, 'src', 'util.ts'),", "path.join(ROOT, 'src', 'util.ts'),\n  path.join(ROOT, 'src', 'db.ts'),"));
      git(dir, ['add', 'scripts/parser-fingerprint.mjs']);
      const run = runHook(dir);
      expect(run.status, 'the hook exit status').toBe(1);
      expect(run.stdout + run.stderr, 'the refusal names the stale digest').toContain('src/parser_fingerprint.ts is stale');
    });
  });

  // Provenance: HAND-DERIVED: a comment-only generator edit leaves the source set and the digest unchanged, so it passes.
  it('accepts a staged generator edit that leaves the digest sources unchanged', () => {
    withFixture((dir) => {
      const script = path.join(dir, 'scripts', GENERATOR);
      appendFileSync(script, '\n// fixture comment\n');
      git(dir, ['add', 'scripts/parser-fingerprint.mjs']);
      const run = runHook(dir);
      expect(run.status, run.stdout + run.stderr).toBe(0);
    });
  });

  // Provenance: CAPTURE: git 2.53 on Windows rejects a newline in an index path; U+2028 is accepted, and `.` skips it too.
  it('refuses a staged language module whose path holds U+2028 and whose digest is not staged', () => {
    withFixture((dir) => {
      const blob = execFileSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], {
        env: ENV,
        input: 'export const x = 1;\n',
        encoding: 'utf8',
      }).trim();
      git(dir, ['update-index', '--add', '--cacheinfo', `100644,${blob},src/languages/foo\u2028bar.ts`]);
      const run = runHook(dir);
      expect(run.status, 'the hook exit status').toBe(1);
      expect(run.stdout + run.stderr, 'the refusal names the stale digest').toContain('src/parser_fingerprint.ts is stale');
    });
  });
});
