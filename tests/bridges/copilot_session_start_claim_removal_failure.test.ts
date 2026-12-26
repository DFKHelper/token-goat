import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COPILOT_SESSION_START_HELPERS } from '../../src/bridges/copilot_session_start.js';

// Provenance: a directory at the claim path makes rmSync fail with ERR_FS_EISDIR on every platform, a real removal failure without a permission trick.
const requireFromHere = createRequire(import.meta.url);

/** Extracts the stamp helper from the emitted helper script and binds it to this test's require and process. */
function stampFrom(source: string): (payload: unknown, dropClaim: boolean) => void {
  const start = source.indexOf('function stampSessionStartOwedFiles(');
  const end = source.indexOf('async function runBoundedSessionStart');
  if (start === -1 || end === -1) throw new Error('stamp markers not found in emitted helper script');
  return new Function('require', 'process', source.slice(start, end) + '\nreturn stampSessionStartOwedFiles;')(requireFromHere, process) as (payload: unknown, dropClaim: boolean) => void;
}

let home: string;
let savedHome: string | undefined;
let stderr: string[];
let stderrSpy: ReturnType<typeof vi.spyOn>;
let stdoutSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-copilot-claim-'));
  savedHome = process.env['TOKEN_GOAT_HOME'];
  process.env['TOKEN_GOAT_HOME'] = home;
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  stderr = [];
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  });
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  stderrSpy.mockRestore();
  stdoutSpy.mockRestore();
  if (savedHome === undefined) delete process.env['TOKEN_GOAT_HOME'];
  else process.env['TOKEN_GOAT_HOME'] = savedHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('copilot session-start claim removal', () => {
  it('reports a claim it cannot remove on stderr, still stamps the start, and writes nothing to stdout', () => {
    const claim = path.join(home, 'sessions', 'sess-removal.session-start-owed');
    fs.mkdirSync(claim);
    const stamp = stampFrom(COPILOT_SESSION_START_HELPERS);
    expect(() => stamp({ session_id: 'sess-removal' }, true)).not.toThrow();
    expect(stderr.join('')).toContain(claim);
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, 'sessions', 'sess-removal.session-start'))).toBe(true);
  });

  it('stays silent when the claim is already gone', () => {
    const stamp = stampFrom(COPILOT_SESSION_START_HELPERS);
    stamp({ session_id: 'sess-gone' }, true);
    expect(stderr.join('')).not.toContain('could not remove');
    expect(stdoutSpy).not.toHaveBeenCalled();
  });
});
