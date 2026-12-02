import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { killIfCommandLine, tiedToHandles } from './helpers/kill_if_command_line.js';

const toPosix = (path: string): string => path.replace(/\\/g, '/');
const systemRoot = toPosix(process.env.SystemRoot ?? 'C:/Windows');
const programFiles = toPosix(process.env.ProgramFiles ?? 'C:/Program Files');
const POWERSHELL = `${systemRoot}/System32/WindowsPowerShell/v1.0/powershell.exe`;
const GIT_BASH = `${programFiles}/Git/usr/bin/bash.exe`;
const LEG_RUN = toPosix(fileURLToPath(new URL('../.lefthook-scripts/leg-run.sh', import.meta.url)));
const RUNNABLE = process.platform === 'win32' && existsSync(POWERSHELL) && existsSync(GIT_BASH);
const SUITE = RUNNABLE
  ? 'prepush-job launcher'
  : 'prepush-job launcher skipped: needs Windows (Job Objects, Windows PowerShell) and Git Bash';

// A CIM error exits 3, and output without the END marker throws in lookup(), so a broken probe never reads as zero.
const LOOKUP_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  Get-CimInstance -ClassName $env:LOOKUP_CLASS -ErrorAction Stop |',
  '    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:LOOKUP_NEEDLE) } |',
  "    ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.Name }",
  "  'END'",
  '} catch {',
  "  [Console]::Error.WriteLine('lookup failed: ' + $_.Exception.Message)",
  '  exit 3',
  '}',
].join('\n');
const LOOKUP_ENCODED = Buffer.from(LOOKUP_SCRIPT, 'utf16le').toString('base64');

interface Found {
  pid: number;
  name: string;
}

function lookup(needle: string, cimClass = 'Win32_Process'): Found[] {
  const run = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', LOOKUP_ENCODED], {
    env: { ...process.env, LOOKUP_NEEDLE: needle, LOOKUP_CLASS: cimClass },
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`process lookup exited ${String(run.status)}: ${run.stderr.trim()}`);
  const lines = run.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines[lines.length - 1] !== 'END') {
    throw new Error(`process lookup lacks the END marker: ${lines.slice(-2).join(' | ')}`);
  }
  return lines.slice(0, -1).map((line) => {
    const space = line.indexOf(' ');
    return { pid: Number(line.slice(0, space)), name: line.slice(space + 1) };
  });
}

const recorded = new Map<number, string>();
const owned: ChildProcess[] = [];
const dirs: string[] = [];

function track(identity: string): number[] {
  const pids = lookup(identity).map((found) => found.pid);
  for (const pid of pids) recorded.set(pid, identity);
  return pids;
}

async function waitUntil(what: string, ready: () => boolean, timeoutMs = 15000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() >= until) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resume) => setTimeout(resume, 200));
  }
}

function readPids(file: string): number[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .map(Number);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function spawnTracked(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const child = spawn(command, args, { windowsHide: true, ...options });
  owned.push(child);
  return child;
}

function ended(child: ChildProcess, event: 'exit' | 'close'): Promise<number | null> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    if (event === 'exit') child.once('exit', (code: number | null) => resolve(code));
    else child.once('close', (code: number | null) => resolve(code));
  });
}

// The tag travels in the environment, so the launcher's own argv never names it.
function legScript(pingCount: number): string {
  return [
    '#!/usr/bin/env bash',
    'TAG="$PREPUSH_TEST_TAG"',
    'READY="$1"',
    `/usr/bin/bash -c 'sleep 300; echo done' "$TAG" >/dev/null 2>&1 &`,
    `ping -n ${pingCount} 127.0.0.1 >/dev/null 2>&1 &`,
    'sleep 1',
    ': > "$READY"',
    'wait',
    '',
  ].join('\n');
}

function stragglerScript(pingCount: number): string {
  return [
    '#!/usr/bin/env bash',
    'TAG="$PREPUSH_TEST_TAG"',
    'READY="$1"',
    `/usr/bin/bash -c 'sleep 300; echo done' "$TAG" >/dev/null 2>&1 &`,
    `ping -n ${pingCount} 127.0.0.1 >/dev/null 2>&1 &`,
    'sleep 1',
    ': > "$READY"',
    'sleep 6',
    'exit 7',
    '',
  ].join('\n');
}

interface Tree {
  tag: string;
  needle: string;
  owner: ChildProcess;
  leg: ChildProcess;
  exit: Promise<number | null>;
  closed: Promise<number | null>;
  stderr: () => string;
  ready: string;
  stop: string;
  pidsFile: string;
  before: number[];
}

function startTree(kind: 'leg' | 'straggle', deadlineS: number, extraEnv: Record<string, string> = {}): Tree {
  const dir = mkdtempSync(join(tmpdir(), 'prepush-jobrun-'));
  dirs.push(dir);
  const tag = `jobrun-${process.pid}-${randomBytes(6).toString('hex')}`;
  const pingCount = 200000 + Math.floor(Math.random() * 700000);
  const script = join(dir, `${kind}.sh`);
  writeFileSync(script, kind === 'leg' ? legScript(pingCount) : stragglerScript(pingCount));
  const owner = spawnTracked(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (owner.pid === undefined) throw new Error('owner process did not start');
  const ready = toPosix(join(dir, 'ready'));
  const stop = toPosix(join(dir, 'stop'));
  const pidsFile = toPosix(join(dir, 'pids.txt'));
  const leg = spawnTracked(
    GIT_BASH,
    [LEG_RUN, '--owner-winpid', String(owner.pid), '--stop-file', stop, '--deadline-s', String(deadlineS), '--', '/usr/bin/bash', toPosix(script), ready],
    {
      env: { ...process.env, PREPUSH_JOB_PIDS_FILE: pidsFile, PREPUSH_TEST_TAG: tag, ...extraEnv },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  leg.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  return {
    tag,
    needle: `-n ${pingCount} 127.0.0.1`,
    owner,
    leg,
    exit: ended(leg, 'exit'),
    closed: ended(leg, 'close'),
    stderr: () => stderr,
    ready,
    stop,
    pidsFile,
    before: [],
  };
}

async function awaitTree(tree: Tree): Promise<void> {
  await waitUntil('the ready marker', () => existsSync(tree.ready));
  await waitUntil('the tagged grandchild', () => track(tree.tag).length > 0);
  await waitUntil('the ping grandchild', () => track(tree.needle).length > 0);
  tree.before = [...track(tree.tag), ...track(tree.needle)];
}

async function expectTreeEnded(tree: Tree): Promise<void> {
  const snapshot = readPids(tree.pidsFile);
  expect(snapshot.length).toBeGreaterThanOrEqual(2);
  for (const pid of tree.before) expect(snapshot).toContain(pid);
  await waitUntil(
    'the leftover lookup to read zero',
    () => track(tree.tag).length === 0 && track(tree.needle).length === 0,
    2000,
  );
  // conhost.exe joins the job for console children, so the snapshot holds it and it must end with the job.
  for (const pid of snapshot) expect(isAlive(pid), `pid ${pid} outlived its job`).toBe(false);
}

describe.skipIf(!RUNNABLE)(SUITE, () => {
  afterEach(() => {
    try {
      for (const child of owned.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
      for (const [pid, identity] of recorded) {
        killIfCommandLine(pid, (commandLine) => commandLine.includes(identity), { tree: true });
      }
    } finally {
      recorded.clear();
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('owner exit ends the leg tree and exits 126', async () => {
    const tree = startTree('leg', 60);
    await awaitTree(tree);
    tree.owner.kill();
    expect(await tree.exit).toBe(126);
    await expectTreeEnded(tree);
  }, 60000);

  it('stop file ends the leg tree and exits 125', async () => {
    const tree = startTree('leg', 60);
    await awaitTree(tree);
    writeFileSync(tree.stop, '');
    expect(await tree.exit).toBe(125);
    await expectTreeEnded(tree);
  }, 60000);

  it('deadline ends the leg tree and exits 124', async () => {
    const tree = startTree('leg', 12);
    await awaitTree(tree);
    expect(await tree.exit).toBe(124);
    await expectTreeEnded(tree);
  }, 60000);

  it('leg exit ends its stragglers and returns the leg code 7', async () => {
    const tree = startTree('straggle', 60);
    await awaitTree(tree);
    expect(await tree.exit).toBe(7);
    await expectTreeEnded(tree);
  }, 60000);

  it('positive control: the leftover lookup sees a live tagged process and reads zero once its tree is killed', async () => {
    const tag = `jobrun-control-${process.pid}-${randomBytes(6).toString('hex')}`;
    const control = spawnTracked(GIT_BASH, ['-c', 'sleep 60; echo done', tag], { stdio: 'ignore' });
    await waitUntil('the control process', () => track(tag).length > 0);
    if (control.pid === undefined) throw new Error('control process did not start');
    const killed = killIfCommandLine(control.pid, (commandLine) => commandLine.includes(tag), {
      tree: true,
      tied: tiedToHandles([control]),
    });
    expect(killed).toBe(true);
    await waitUntil('the control tree to read zero', () => track(tag).length === 0, 2000);
  }, 60000);

  it('leftover lookup throws on a CIM error instead of reading zero', () => {
    expect(() => lookup(`jobrun-absent-${process.pid}`, 'Win32_NoSuchClass')).toThrow(/lookup failed/);
  });

  it('Add-Type refusal gives one stderr line and exit 70 with no job started', async () => {
    const tree = startTree('leg', 60, { PREPUSH_JOB_FAULT: 'addtype' });
    expect(await tree.closed).toBe(70);
    const lines = tree.stderr().trim().split(/\r?\n/);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Add-Type');
    expect(existsSync(tree.ready)).toBe(false);
    expect(existsSync(tree.pidsFile)).toBe(false);
  }, 60000);

  it('CreateJobObject refusal gives one stderr line and exit 70 with no job started', async () => {
    const tree = startTree('leg', 60, { PREPUSH_JOB_FAULT: 'createjob' });
    expect(await tree.closed).toBe(70);
    const lines = tree.stderr().trim().split(/\r?\n/);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('CreateJobObject');
    expect(existsSync(tree.ready)).toBe(false);
    expect(existsSync(tree.pidsFile)).toBe(false);
  }, 60000);

  it('usage error exits 2 with one stderr line', () => {
    const run = spawnSync(GIT_BASH, [LEG_RUN, '--owner-winpid', '0'], {
      encoding: 'utf8',
      timeout: 30000,
      windowsHide: true,
    });
    expect(run.status).toBe(2);
    expect(run.stderr.trim().split(/\r?\n/)).toHaveLength(1);
  });
});
