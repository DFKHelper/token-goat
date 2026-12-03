import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { killIfCommandLine } from './helpers/kill_if_command_line.js';

const toPosix = (path: string): string => path.replace(/\\/g, '/');
const systemRoot = toPosix(process.env.SystemRoot ?? 'C:/Windows');
const programFiles = toPosix(process.env.ProgramFiles ?? 'C:/Program Files');
const POWERSHELL = `${systemRoot}/System32/WindowsPowerShell/v1.0/powershell.exe`;
const GIT_BASH = `${programFiles}/Git/usr/bin/bash.exe`;
const LEG_RUN = toPosix(fileURLToPath(new URL('../.lefthook-scripts/leg-run.sh', import.meta.url)));
const MJS = toPosix(fileURLToPath(new URL('../scripts/prepush-jobrun.mjs', import.meta.url)));
const BASH = process.platform === 'win32' ? GIT_BASH : 'bash';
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
  "    ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.CreationDate.ToFileTimeUtc(), $_.Name }",
  "  'END'",
  '} catch {',
  "  [Console]::Error.WriteLine('lookup failed: ' + $_.Exception.Message)",
  '  exit 3',
  '}',
].join('\n');
const LOOKUP_ENCODED = Buffer.from(LOOKUP_SCRIPT, 'utf16le').toString('base64');

// The creation time of one process: a recorded pid is ours only while it still reads the time it was recorded with.
const CREATED_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$p = Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId=$($env:LOOKUP_PID)")',
  "if ($null -eq $p) { 'gone' } else { [string]$p.CreationDate.ToFileTimeUtc() }",
].join('\n');
const CREATED_ENCODED = Buffer.from(CREATED_SCRIPT, 'utf16le').toString('base64');

interface Found {
  pid: number;
  created: string;
  name: string;
}

function lookup(needle: string, cimClass = 'Win32_Process'): Found[] {
  const run = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', LOOKUP_ENCODED], {
    cwd: makeDir(),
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
    const match = /^(\d+) (\d+) (.+)$/.exec(line);
    if (match === null) throw new Error(`process lookup printed an unreadable line: ${line}`);
    return { pid: Number(match[1]), created: String(match[2]), name: String(match[3]) };
  });
}

// pid to creation time at record: reapRecorded checks this, never the command line.
const recorded = new Map<number, string>();
const owned: ChildProcess[] = [];
const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prepush-jobrun-'));
  dirs.push(dir);
  return dir;
}

function scratch(): { result: string; stop: string } {
  const dir = makeDir();
  return { result: toPosix(join(dir, 'result.txt')), stop: toPosix(join(dir, 'stop')) };
}

function launcherArgs(stop: string, result: string, deadlineS: number, command: string[]): string[] {
  return ['--owner-winpid', String(process.pid), '--stop-file', stop, '--deadline-s', String(deadlineS), '--result-file', result, '--', ...command];
}

function runLeg(args: string[], env?: NodeJS.ProcessEnv) {
  return spawnSync(BASH, [LEG_RUN, ...args], { encoding: 'utf8', timeout: 30000, windowsHide: true, cwd: makeDir(), env });
}

function track(identity: string): number[] {
  const found = lookup(identity);
  for (const hit of found) recorded.set(hit.pid, hit.created);
  return found.map((hit) => hit.pid);
}

function createdAt(pid: number): string | null {
  const run = spawnSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-EncodedCommand', CREATED_ENCODED], {
    cwd: tmpdir(),
    env: { ...process.env, LOOKUP_PID: String(pid) },
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
  if (run.status !== 0) throw new Error(`creation-time probe for pid ${pid} exited ${String(run.status)}: ${run.stderr.trim()}`);
  const text = run.stdout.trim();
  if (text === 'gone') return null;
  if (!/^\d+$/.test(text)) throw new Error(`creation-time probe for pid ${pid} printed an unreadable value: ${text}`);
  return text;
}

/** Ends each recorded process that still reads the creation time it was recorded with, tree and all; returns the pids it ended and throws on one that will not end. */
function reapRecorded(): number[] {
  const ended: number[] = [];
  for (const [pid, created] of recorded) {
    const ours = (): boolean => createdAt(pid) === created;
    // Gone, or its number reused by another process: not ours, so nothing is signaled.
    if (!ours()) continue;
    if (killIfCommandLine(pid, ours, { tree: true, tied: ours })) {
      ended.push(pid);
    } else if (ours()) {
      throw new Error(`recorded pid ${pid} still reads its creation time after the tree kill`);
    }
  }
  return ended;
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

function readOutcome(file: string): string {
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const closedChildren = new WeakSet<ChildProcess>();

function spawnTracked(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const child = spawn(command, args, { windowsHide: true, cwd: makeDir(), ...options });
  owned.push(child);
  child.once('close', () => {
    closedChildren.add(child);
  });
  return child;
}

// Resolves true once the child's stdio closes, which for a launcher means its job has ended; false if the wait times out.
function closedWithin(child: ChildProcess, ms: number): Promise<boolean> {
  if (closedChildren.has(child)) return Promise.resolve(true);
  return new Promise((resume) => {
    const timer = setTimeout(() => resume(false), ms);
    child.once('close', () => {
      clearTimeout(timer);
      resume(true);
    });
  });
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
  result: string;
  before: number[];
}

function startTree(kind: 'leg' | 'straggle', deadlineS: number, extraEnv: Record<string, string> = {}): Tree {
  const dir = makeDir();
  const tag = `jobrun-${process.pid}-${randomBytes(6).toString('hex')}`;
  const pingCount = 200000 + Math.floor(Math.random() * 700000);
  const script = join(dir, `${kind}.sh`);
  writeFileSync(script, kind === 'leg' ? legScript(pingCount) : stragglerScript(pingCount));
  const owner = spawnTracked(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (owner.pid === undefined) throw new Error('owner process did not start');
  const ready = toPosix(join(dir, 'ready'));
  const stop = toPosix(join(dir, 'stop'));
  const pidsFile = toPosix(join(dir, 'pids.txt'));
  const result = toPosix(join(dir, 'result.txt'));
  const leg = spawnTracked(
    GIT_BASH,
    [LEG_RUN, '--owner-winpid', String(owner.pid), '--stop-file', stop, '--deadline-s', String(deadlineS), '--result-file', result, '--', '/usr/bin/bash', toPosix(script), ready],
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
    result,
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
  afterEach(async () => {
    const children = owned.splice(0);
    const stuck: number[] = [];
    try {
      for (const child of children) {
        if (!closedChildren.has(child)) child.kill();
      }
      const closed = await Promise.all(children.map((child) => closedWithin(child, 5000)));
      children.forEach((child, index) => {
        if (!closed[index] && child.pid !== undefined) stuck.push(child.pid);
      });
      const signaled = reapRecorded();
      if (stuck.length > 0) throw new Error(`launcher child pid(s) ${stuck.join(', ')} did not close within 5000 ms; the job may still be running`);
      if (signaled.length > 0) throw new Error(`recorded process(es) outlived their row; signaled pids [${signaled.join(', ')}]`);
    } finally {
      recorded.clear();
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reapRecorded ends a recorded leftover only while its creation time matches, and reports the pid it ended', async () => {
    const needle = `reap-row-${process.pid}-${Date.now()}`;
    const child = spawnTracked(process.execPath, ['-e', 'setTimeout(() => {}, 300000)', needle], { stdio: 'ignore' });
    const pid = child.pid ?? 0;
    await waitUntil('the recorded leftover to show in the process table', () => track(needle).includes(pid));
    // A creation time that no longer matches marks a reused number: that process is not ours and must survive.
    recorded.set(pid, '0');
    expect(reapRecorded()).toEqual([]);
    expect(isAlive(pid)).toBe(true);
    track(needle);
    expect(reapRecorded()).toEqual([pid]);
    expect(isAlive(pid)).toBe(false);
  }, 60000);

  it('owner exit ends the leg tree and exits 126', async () => {
    const tree = startTree('leg', 60);
    await awaitTree(tree);
    tree.owner.kill();
    expect(await tree.exit).toBe(126);
    expect(readOutcome(tree.result)).toBe('owner');
    await expectTreeEnded(tree);
  }, 60000);

  it('stop file ends the leg tree and exits 125', async () => {
    const tree = startTree('leg', 60);
    await awaitTree(tree);
    writeFileSync(tree.stop, '');
    expect(await tree.exit).toBe(125);
    expect(readOutcome(tree.result)).toBe('stop');
    await expectTreeEnded(tree);
  }, 60000);

  it('deadline ends the leg tree and exits 124', async () => {
    const tree = startTree('leg', 20);
    await awaitTree(tree);
    expect(await tree.exit).toBe(124);
    expect(readOutcome(tree.result)).toBe('deadline');
    await expectTreeEnded(tree);
  }, 60000);

  it('leg exit ends its stragglers and returns the leg code 7', async () => {
    const tree = startTree('straggle', 60);
    await awaitTree(tree);
    expect(await tree.exit).toBe(7);
    expect(readOutcome(tree.result)).toBe('leg');
    await expectTreeEnded(tree);
  }, 60000);

  it('positive control: the leftover lookup sees a live tagged process and reads zero once its tree is killed', async () => {
    const tag = `jobrun-control-${process.pid}-${randomBytes(6).toString('hex')}`;
    const control = spawnTracked(GIT_BASH, ['-c', 'sleep 60; echo done', tag], { stdio: 'ignore' });
    await waitUntil('the control process', () => track(tag).length > 0);
    if (control.pid === undefined) throw new Error('control process did not start');
    expect(reapRecorded()).toContain(control.pid);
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
    expect(readOutcome(tree.result)).toBe('refused');
    expect(existsSync(tree.ready)).toBe(false);
    expect(existsSync(tree.pidsFile)).toBe(false);
  }, 60000);

  it('a NULL std handle is replaced by NUL and the leg still runs in the job', () => {
    const { result, stop } = scratch();
    const run = runLeg(launcherArgs(stop, result, 30, ['/usr/bin/bash', '-c', 'exit 0']), { ...process.env, PREPUSH_JOB_FAULT: 'stdhandle' });
    expect(run.status).toBe(0);
    expect(readOutcome(result)).toBe('leg');
  }, 60000);

  it('an unopenable NUL for a NULL std handle gives one stderr line, exit 70 and outcome refused', () => {
    const { result, stop } = scratch();
    const run = runLeg(launcherArgs(stop, result, 30, ['/usr/bin/bash', '-c', 'exit 0']), { ...process.env, PREPUSH_JOB_FAULT: 'nulhandle' });
    expect(run.status).toBe(70);
    expect(readOutcome(result)).toBe('refused');
    expect(run.stderr.trim().split(/\r?\n/)).toHaveLength(1);
    expect(run.stderr).toContain('NUL');
  }, 60000);

  it('CreateJobObject refusal gives one stderr line and exit 70 with no job started', async () => {
    const tree = startTree('leg', 60, { PREPUSH_JOB_FAULT: 'createjob' });
    expect(await tree.closed).toBe(70);
    const lines = tree.stderr().trim().split(/\r?\n/);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('CreateJobObject');
    expect(readOutcome(tree.result)).toBe('refused');
    expect(existsSync(tree.ready)).toBe(false);
    expect(existsSync(tree.pidsFile)).toBe(false);
  }, 60000);

  it('a leg that exits 125 yields outcome leg and exit 125', () => {
    const { result, stop } = scratch();
    const run = runLeg(launcherArgs(stop, result, 30, ['/usr/bin/bash', '-c', 'exit 125']));
    expect(run.status).toBe(125);
    expect(readOutcome(result)).toBe('leg');
  }, 60000);

  it('leg stdout reaches the caller', () => {
    const { result, stop } = scratch();
    const run = runLeg(launcherArgs(stop, result, 30, ['/usr/bin/bash', '-c', 'echo LEG-STDOUT-PROBE']));
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('LEG-STDOUT-PROBE');
    expect(readOutcome(result)).toBe('leg');
  }, 60000);

  it('a supervision failure exits 71 with outcome supervise-error', async () => {
    const tree = startTree('leg', 60, { PREPUSH_JOB_FAULT: 'supervise' });
    await awaitTree(tree);
    writeFileSync(tree.stop, '');
    expect(await tree.exit).toBe(71);
    expect(readOutcome(tree.result)).toBe('supervise-error');
    await expectTreeEnded(tree);
  }, 60000);

  it('Windows without PowerShell refuses with exit 69 and outcome refused', () => {
    const { result, stop } = scratch();
    const emptyRoot = toPosix(makeDir());
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'SYSTEMROOT') delete env[key];
    }
    // leg-run reads SYSTEMROOT case-sensitively while Node may carry SystemRoot, so both name an empty directory.
    env.SYSTEMROOT = emptyRoot;
    env.SystemRoot = emptyRoot;
    const run = runLeg(launcherArgs(stop, result, 30, ['/usr/bin/bash', '-c', 'exit 0']), env);
    expect(run.status).toBe(69);
    expect(readOutcome(result)).toBe('refused');
    expect(run.stderr).toContain('no Windows PowerShell');
  });
});

describe.skipIf(process.platform === 'win32' && !existsSync(GIT_BASH))('prepush-job launcher argument and host checks', () => {
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('usage error exits 2 with one stderr line', () => {
    const run = runLeg(['--owner-winpid', '0']);
    expect(run.status).toBe(2);
    expect(run.stderr.trim().split(/\r?\n/)).toHaveLength(1);
  });

  it('an owner pid above int32 exits 2 and writes no outcome word', () => {
    const { result, stop } = scratch();
    const run = runLeg(['--owner-winpid', '2147483648', '--stop-file', stop, '--deadline-s', '5', '--result-file', result, '--', 'true']);
    expect(run.status).toBe(2);
    expect(existsSync(result)).toBe(false);
    expect(run.stderr.trim().split(/\r?\n/)).toHaveLength(1);
  });

  it('a missing --result-file exits 2', () => {
    const { stop } = scratch();
    const run = runLeg(['--owner-winpid', String(process.pid), '--stop-file', stop, '--deadline-s', '5', '--', 'true']);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('leg-run: usage:');
    expect(run.stderr.trim().split(/\r?\n/)).toHaveLength(1);
  });

  it('leg-run.sh dispatches to the launcher and returns the leg exit code', () => {
    const { result, stop } = scratch();
    const run = runLeg(launcherArgs(stop, result, 30, ['/usr/bin/bash', '-c', 'exit 0']));
    expect(run.status).toBe(0);
    expect(readOutcome(result)).toBe('leg');
  }, 60000);

  it('a program that does not resolve exits 127 with outcome refused', () => {
    const { result, stop } = scratch();
    const run = runLeg(launcherArgs(stop, result, 30, ['prepush-no-such-program']));
    expect(run.status).toBe(127);
    expect(readOutcome(result)).toBe('refused');
    expect(run.stderr.trim().split(/\r?\n/)).toHaveLength(1);
  }, 60000);

  it('the launcher usage error writes outcome refused to the result file', () => {
    const { result, stop } = scratch();
    const run = spawnSync(process.execPath, [MJS, '--owner-winpid', '2147483648', '--stop-file', stop, '--deadline-s', '5', '--result-file', result, '--', 'true'], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    expect(run.status).toBe(2);
    expect(readOutcome(result)).toBe('refused');
    expect(run.stderr.trim().split(/\r?\n/)).toHaveLength(1);
  }, 60000);
});

// POSIX rows drive the leg-run.sh exec path into scripts/prepush-jobrun.mjs; they need Linux (the process scan reads /proc) with Node and are skipped elsewhere.
describe.skipIf(process.platform !== 'linux')('prepush-jobrun POSIX launcher', () => {
  const WAIT_SCRIPT = ['sleep 300 &', 'echo "$$ $!" > "$2"', ': > "$1"', 'wait'].join('\n');
  const EXIT_SCRIPT = ['sleep 300 &', 'echo "$$ $!" > "$2"', ': > "$1"', 'exit 7'].join('\n');
  const OWNER_SCRIPT = [
    "const { spawn } = require('node:child_process');",
    'const [leg, stop, result, ready, pids, script] = process.argv.slice(2);',
    "spawn('bash', [leg, '--owner-winpid', String(process.pid), '--stop-file', stop, '--deadline-s', '60', '--result-file', result, '--', 'bash', script, ready, pids], { stdio: 'ignore' });",
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const owners: ChildProcess[] = [];
  const trees: Array<{ tag: string; stop: string }> = [];
  // Bounded rescans: a process can fork between passes, so the reaper repeats until the tag is gone.
  const REAP_PASSES = 5;

  // Reads one process's environment for this run's tag; a process that is gone or unreadable is not ours.
  function hasTag(pid: number, tag: string): boolean {
    try {
      return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`PREPUSH_TEST_TAG=${tag}`);
    } catch {
      return false;
    }
  }

  // Finds every process whose environment carries this run's tag; zombies have no environment and are skipped.
  function taggedPids(tag: string): number[] {
    return readdirSync('/proc')
      .filter((entry) => /^\d+$/.test(entry) && hasTag(Number(entry), tag))
      .map(Number);
  }

  // Signals every process still carrying the tag, whatever its argv, and returns only the pids it signaled.
  function reapTagged(tag: string): number[] {
    const ours = (pid: number) => hasTag(pid, tag);
    const signaled = new Set<number>();
    for (let pass = 0; pass < REAP_PASSES; pass++) {
      const remaining = taggedPids(tag);
      if (remaining.length === 0) break;
      for (const pid of remaining) {
        if (killIfCommandLine(pid, () => ours(pid), { signal: 'SIGKILL', tied: ours })) signaled.add(pid);
      }
    }
    return [...signaled];
  }

  function legPidOf(pids: string): number | undefined {
    if (!existsSync(pids)) return undefined;
    return Number(readFileSync(pids, 'utf8').trim().split(' ')[0]);
  }

  function liveGroupMembers(pgid: number): number[] {
    return readdirSync('/proc')
      .filter((entry) => /^\d+$/.test(entry))
      .map(Number)
      .filter((pid) => {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          return fields[2] === String(pgid) && fields[0] !== 'Z';
        } catch {
          return false;
        }
      });
  }

  async function expectTreeEnded(tag: string, pids: string): Promise<void> {
    await waitUntil('the tagged processes to end', () => taggedPids(tag).length === 0, 10000);
    const legPid = legPidOf(pids);
    expect(legPid, 'the leg pid was not recorded').toBeDefined();
    if (legPid === undefined) return;
    await waitUntil('the leg process group to end', () => liveGroupMembers(legPid).length === 0, 10000);
  }

  function startRun(script: string, deadlineS: number, extraEnv: Record<string, string> = {}) {
    const dir = makeDir();
    const scriptPath = toPosix(join(dir, 'leg.sh'));
    writeFileSync(scriptPath, script);
    const tag = randomBytes(8).toString('hex');
    const paths = {
      tag,
      result: toPosix(join(dir, 'result.txt')),
      stop: toPosix(join(dir, 'stop')),
      ready: toPosix(join(dir, 'ready')),
      pids: toPosix(join(dir, 'pids')),
    };
    const args = [LEG_RUN, ...launcherArgs(paths.stop, paths.result, deadlineS, [BASH, scriptPath, paths.ready, paths.pids])];
    const launcher = spawn(BASH, args, { cwd: dir, env: { ...process.env, ...extraEnv, PREPUSH_TEST_TAG: tag }, stdio: 'ignore' });
    trees.push({ tag, stop: paths.stop });
    return { ...paths, launcher, exited: ended(launcher, 'exit') };
  }

  afterEach(async () => {
    for (const owner of owners.splice(0)) {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
    }
    let outlived = false;
    const signaled: number[] = [];
    for (const { tag, stop } of trees.splice(0)) {
      writeFileSync(stop, '');
      const deadline = Date.now() + 15000;
      while (taggedPids(tag).length > 0 && Date.now() < deadline) await new Promise((resume) => setTimeout(resume, 50));
      if (taggedPids(tag).length > 0) outlived = true;
      signaled.push(...reapTagged(tag));
    }
    if (outlived || signaled.length > 0) throw new Error(`POSIX launcher tree outlived its stop file; signaled tagged pids [${signaled.join(', ')}]`);
  });

  it('owner death ends the whole group and records outcome owner', async () => {
    const dir = makeDir();
    const tag = randomBytes(8).toString('hex');
    const legScript = toPosix(join(dir, 'leg.sh'));
    const ownerScript = toPosix(join(dir, 'owner.cjs'));
    const result = toPosix(join(dir, 'result.txt'));
    const ready = toPosix(join(dir, 'ready'));
    const pids = toPosix(join(dir, 'pids'));
    writeFileSync(legScript, WAIT_SCRIPT);
    writeFileSync(ownerScript, OWNER_SCRIPT);
    trees.push({ tag, stop: toPosix(join(dir, 'stop')) });
    const owner = spawn(process.execPath, [ownerScript, LEG_RUN, toPosix(join(dir, 'stop')), result, ready, pids, legScript], {
      env: { ...process.env, PREPUSH_TEST_TAG: tag },
      stdio: 'ignore',
    });
    owners.push(owner);
    await waitUntil('the leg to start', () => existsSync(ready));
    owner.kill('SIGKILL');
    await waitUntil('the launcher to record owner', () => readOutcome(result) === 'owner', 10000);
    await expectTreeEnded(tag, pids);
  }, 30000);

  it('stop file ends the group and records outcome stop with exit 125', async () => {
    const run = startRun(WAIT_SCRIPT, 60);
    await waitUntil('the leg to start', () => existsSync(run.ready));
    writeFileSync(run.stop, '');
    expect(await run.exited).toBe(125);
    expect(readOutcome(run.result)).toBe('stop');
    await expectTreeEnded(run.tag, run.pids);
  }, 30000);

  it('deadline ends the group and records outcome deadline with exit 124', async () => {
    const run = startRun(WAIT_SCRIPT, 2);
    expect(await run.exited).toBe(124);
    expect(readOutcome(run.result)).toBe('deadline');
    await expectTreeEnded(run.tag, run.pids);
  }, 30000);

  it('a leg that exits with a straggler records outcome leg with its code and ends the straggler', async () => {
    const run = startRun(EXIT_SCRIPT, 60);
    expect(await run.exited).toBe(7);
    expect(readOutcome(run.result)).toBe('leg');
    await expectTreeEnded(run.tag, run.pids);
  }, 30000);

  it('SIGINT to the launcher ends the group and records outcome stop with exit 125', async () => {
    const run = startRun(WAIT_SCRIPT, 60);
    await waitUntil('the leg to start', () => existsSync(run.ready));
    run.launcher.kill('SIGINT');
    expect(await run.exited).toBe(125);
    expect(readOutcome(run.result)).toBe('stop');
    await expectTreeEnded(run.tag, run.pids);
  }, 30000);

  it('a group that cannot be created refuses with exit 70 and outcome refused', () => {
    const { result, stop } = scratch();
    const run = runLeg(launcherArgs(stop, result, 5, ['true']), { ...process.env, PREPUSH_JOBRUN_FAULT: 'group' });
    expect(run.status).toBe(70);
    expect(readOutcome(result)).toBe('refused');
    expect(run.stderr).toContain('cannot create the process group');
    expect(run.stderr.trim().split(/\r?\n/)).toHaveLength(1);
  });

  it('a fault in settle ends the group and records outcome supervise-error with exit 71', async () => {
    const run = startRun(WAIT_SCRIPT, 60, { PREPUSH_JOBRUN_FAULT: 'settle' });
    await waitUntil('the leg to start', () => existsSync(run.ready));
    writeFileSync(run.stop, '');
    expect(await run.exited).toBe(71);
    expect(readOutcome(run.result)).toBe('supervise-error');
    await expectTreeEnded(run.tag, run.pids);
  }, 30000);

  it('an uncaught exception ends the group and records outcome supervise-error with exit 71', async () => {
    const run = startRun(WAIT_SCRIPT, 60, { PREPUSH_JOBRUN_FAULT: 'throw' });
    await waitUntil('the leg to start', () => existsSync(run.ready));
    expect(await run.exited).toBe(71);
    expect(readOutcome(run.result)).toBe('supervise-error');
    await expectTreeEnded(run.tag, run.pids);
  }, 30000);

  it('a leg spawn error ends the group and records outcome supervise-error with exit 71', async () => {
    const run = startRun(WAIT_SCRIPT, 60, { PREPUSH_JOBRUN_FAULT: 'spawnerror' });
    await waitUntil('the leg to start', () => existsSync(run.ready));
    expect(await run.exited).toBe(71);
    expect(readOutcome(run.result)).toBe('supervise-error');
    await expectTreeEnded(run.tag, run.pids);
  }, 30000);

  it('reaps a tagged leftover whose argv lacks the test directory', async () => {
    const tag = randomBytes(8).toString('hex');
    const child = spawnTracked('sleep', ['300'], { env: { ...process.env, PREPUSH_TEST_TAG: tag }, stdio: 'ignore' });
    try {
      await waitUntil('the unrelated child to carry the tag', () => child.pid !== undefined && taggedPids(tag).includes(child.pid), 5000);
      expect(reapTagged(tag)).toEqual([child.pid]);
      await waitUntil('the reaped child to exit', () => child.signalCode !== null, 5000);
      expect(child.signalCode).toBe('SIGKILL');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 30000);

  it('reaps a tagged grandchild that outlives its exited launcher child', async () => {
    const tag = randomBytes(8).toString('hex');
    const pidFile = join(makeDir(), 'grandchild.pid');
    // The launcher backgrounds a sleep that inherits the tag, records its pid and exits, so only the tag sweep can reach it.
    const launcher = spawnTracked(BASH, ['-c', 'sleep 300 & echo "$!" > "$1"', 'launcher', pidFile], {
      env: { ...process.env, PREPUSH_TEST_TAG: tag },
      stdio: 'ignore',
    });
    try {
      await waitUntil('the launcher child to exit', () => launcher.exitCode !== null || launcher.signalCode !== null, 5000);
      expect(launcher.exitCode).toBe(0);
      const [grandchild] = readPids(pidFile);
      expect(grandchild, 'the grandchild pid was not recorded').toBeGreaterThan(1);
      expect(taggedPids(tag)).toEqual([grandchild]);
      expect(reapTagged(tag)).toEqual([grandchild]);
      await waitUntil('the tagged grandchild to read zero', () => taggedPids(tag).length === 0, 5000);
    } finally {
      reapTagged(tag);
      if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill('SIGKILL');
    }
  }, 30000);
});
