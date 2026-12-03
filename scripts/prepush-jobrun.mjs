#!/usr/bin/env node
// POSIX leg launcher (ADR task 3): runs one leg in its own process group and ends the whole group on owner death, stop file, deadline, or a launcher signal; same CLI and outcome words as .lefthook-scripts/leg-run.sh, with --owner-winpid read as the owner pid that must be this launcher's parent. Residual: POSIX has no kill-on-close, so a SIGKILL of this launcher or a setsid descendant escapes the group sweep.
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync, writeSync } from 'node:fs';
import { constants as osConstants } from 'node:os';

const FLAGS = new Map([
  ['--owner-winpid', 'owner'],
  ['--stop-file', 'stop'],
  ['--deadline-s', 'deadline'],
  ['--result-file', 'result'],
]);
const USAGE = 'prepush-jobrun: usage: prepush-jobrun.mjs --owner-winpid N --stop-file P --deadline-s S --result-file P -- cmd args...';
const MAX_INT32 = 2147483647;
const POLL_MS = 250;
const GRACE_MS = 1000;
const DRAIN_MS = 5000;
const FAULT_DELAY_MS = 1000;
const EXIT = { deadline: 124, stop: 125, owner: 126, noProgram: 127, refused: 70, superviseError: 71, usage: 2 };
// live: the group that any exit path must kill; control: the signal state shared with supervise.
const live = { pgid: 0, result: '' };
const control = { stopRequested: null, trigger: null };

function stderrLine(text) {
  try {
    writeSync(2, `${text}\n`);
  } catch {
    // a closed stderr must not stop the group kill or the outcome record
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

function isPositiveInt(text) {
  return /^[0-9]{1,10}$/.test(text) && Number(text) >= 1 && Number(text) <= MAX_INT32;
}

function resultPathFromArgv(argv) {
  const end = argv.indexOf('--');
  const flags = end === -1 ? argv : argv.slice(0, end);
  const index = flags.indexOf('--result-file');
  return index !== -1 && index + 1 < flags.length ? flags[index + 1] : '';
}

function parseArgs(argv) {
  const opts = { owner: '', stop: '', deadline: '', result: '' };
  let index = 0;
  while (index < argv.length && argv[index] !== '--') {
    const key = FLAGS.get(argv[index]);
    if (key === undefined || index + 1 >= argv.length) return null;
    opts[key] = argv[index + 1];
    index += 2;
  }
  if (index >= argv.length) return null;
  const command = argv.slice(index + 1);
  if (command.length === 0 || !isPositiveInt(opts.owner) || !isPositiveInt(opts.deadline)) return null;
  if (opts.stop === '' || opts.result === '') return null;
  return { owner: Number(opts.owner), stop: opts.stop, deadline: Number(opts.deadline), result: opts.result, command };
}

function killLiveGroup() {
  if (live.pgid <= 0) return null;
  try {
    process.kill(-live.pgid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') return error;
  }
  live.pgid = 0;
  return null;
}

function terminate(word, code, message) {
  const failure = killLiveGroup();
  if (message !== undefined) stderrLine(message);
  if (failure !== null) {
    stderrLine(`prepush-jobrun: cannot kill process group ${live.pgid}: ${failure.message}`);
    recordAndExit(live.result, 'supervise-error', EXIT.superviseError);
  }
  recordAndExit(live.result, word, code);
}

function recordAndExit(resultPath, word, code) {
  try {
    writeFileSync(resultPath, word);
  } catch (error) {
    const failure = killLiveGroup();
    if (failure !== null) stderrLine(`prepush-jobrun: cannot kill process group ${live.pgid}: ${failure.message}`);
    stderrLine(`prepush-jobrun: cannot record the outcome in ${resultPath}: ${error.message}`);
    process.exit(EXIT.superviseError);
  }
  process.exit(code);
}

function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function sleep(ms) {
  return new Promise((resume) => setTimeout(resume, ms));
}

async function waitFor(ready, ms) {
  const until = Date.now() + ms;
  while (!ready()) {
    if (Date.now() >= until) return false;
    await sleep(50);
  }
  return true;
}

async function drainGroup(pgid) {
  if (!groupAlive(pgid)) return true;
  signalGroup(pgid, 'SIGTERM');
  if (await waitFor(() => !groupAlive(pgid), GRACE_MS)) return true;
  signalGroup(pgid, 'SIGKILL');
  return waitFor(() => !groupAlive(pgid), DRAIN_MS);
}

function supervise(opts, child) {
  const pgid = child.pid;
  const ctl = { decided: null, legDone: false, settling: false };
  const timers = {};
  const decide = (word, code) => {
    if (ctl.decided === null) ctl.decided = { word, code };
  };
  const settle = async () => {
    if (ctl.settling) return;
    ctl.settling = true;
    clearInterval(timers.poll);
    clearTimeout(timers.deadline);
    if (process.env.PREPUSH_JOBRUN_FAULT === 'settle') throw new Error('injected settle fault');
    const drained = await drainGroup(pgid);
    if (drained) live.pgid = 0;
    await waitFor(() => ctl.legDone, DRAIN_MS);
    if (!drained) terminate('supervise-error', EXIT.superviseError, `prepush-jobrun: process group ${pgid} did not empty after SIGKILL`);
    recordAndExit(opts.result, ctl.decided.word, ctl.decided.code);
  };
  const safeSettle = () => settle().catch((error) => {
    terminate('supervise-error', EXIT.superviseError, `prepush-jobrun: supervision failed: ${errorText(error)}`);
  });
  const trigger = (word) => {
    decide(word, EXIT[word]);
    safeSettle();
  };
  const poll = () => {
    if (ctl.decided !== null) return;
    if (process.ppid !== opts.owner) {
      trigger('owner');
    } else if (existsSync(opts.stop)) {
      trigger('stop');
    }
  };
  child.once('exit', (code, signal) => {
    ctl.legDone = true;
    decide('leg', code !== null ? code : 128 + (osConstants.signals[signal] ?? 0));
    safeSettle();
  });
  timers.poll = setInterval(poll, POLL_MS);
  timers.deadline = setTimeout(() => trigger('deadline'), Math.min(opts.deadline * 1000, MAX_INT32));
  control.trigger = trigger;
  if (control.stopRequested !== null) trigger(control.stopRequested);
}

function onSpawnError(opts, child, error) {
  if (child.pid !== undefined) {
    terminate('supervise-error', EXIT.superviseError, `prepush-jobrun: leg error: ${error.message}`);
  }
  if (error.code === 'ENOENT') {
    stderrLine(`prepush-jobrun: cannot resolve program: ${opts.command[0]}`);
    recordAndExit(opts.result, 'refused', EXIT.noProgram);
  }
  stderrLine(`prepush-jobrun: launch refused: ${error.message}`);
  recordAndExit(opts.result, 'refused', EXIT.refused);
}

function run(opts) {
  live.result = opts.result;
  if (process.ppid !== opts.owner) {
    stderrLine(`prepush-jobrun: launch refused: owner pid ${opts.owner} is not this launcher's parent (ppid ${process.ppid})`);
    recordAndExit(opts.result, 'refused', EXIT.refused);
  }
  if (process.env.PREPUSH_JOBRUN_FAULT === 'group') {
    stderrLine('prepush-jobrun: launch refused: cannot create the process group');
    recordAndExit(opts.result, 'refused', EXIT.refused);
  }
  let child;
  try {
    // owner: this launcher, which drains the group on owner exit, stop file or deadline; dies when the group is empty.
    child = spawn(opts.command[0], opts.command.slice(1), { detached: true, stdio: 'inherit' });
  } catch (error) {
    terminate('refused', EXIT.refused, `prepush-jobrun: launch refused: ${error.message}`);
  }
  live.pgid = child.pid ?? 0;
  child.once('error', (error) => onSpawnError(opts, child, error));
  supervise(opts, child);
  if (process.env.PREPUSH_JOBRUN_FAULT === 'throw') setTimeout(() => { throw new Error('injected uncaught fault'); }, FAULT_DELAY_MS);
  if (process.env.PREPUSH_JOBRUN_FAULT === 'spawnerror') setTimeout(() => child.emit('error', new Error('injected spawn error')), FAULT_DELAY_MS);
}

const request = (word) => {
  control.stopRequested = control.stopRequested ?? word;
  if (control.trigger !== null) control.trigger(word);
};
process.on('SIGINT', () => request('stop'));
process.on('SIGTERM', () => request('stop'));
process.on('SIGHUP', () => request('owner'));
process.on('uncaughtException', (error) => terminate('supervise-error', EXIT.superviseError, `prepush-jobrun: supervision failed: ${errorText(error)}`));
// kill only: the last attempt on any exit path, so no exit leaves the group running.
process.on('exit', () => { killLiveGroup(); });

const launchArgv = process.argv.slice(2);
const opts = parseArgs(launchArgv);
if (opts === null) {
  stderrLine(USAGE);
  const resultPath = resultPathFromArgv(launchArgv);
  if (resultPath !== '') {
    try {
      writeFileSync(resultPath, 'refused');
    } catch {
      // the caller still gets exit 2, the usage code
    }
  }
  process.exit(EXIT.usage);
}
try {
  writeFileSync(opts.result, 'supervise-error');
} catch {
  stderrLine(`prepush-jobrun: cannot write the result file: ${opts.result}`);
  process.exit(EXIT.usage);
}
run(opts);
