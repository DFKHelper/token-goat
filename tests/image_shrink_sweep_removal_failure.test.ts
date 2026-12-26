import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type * as NodeFs from 'node:fs';
import type * as NodeOs from 'node:os';

import { transformSync } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Provenance: the EPERM/ENOENT codes are the errno values Node's unlinkSync raises, injected by the wrapper below rather than set up through permissions.
const injected = vi.hoisted(() => ({ failPath: '', failCode: 'EPERM', tmp: '' }));

vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof NodeOs>();
  return {
    ...original,
    tmpdir: vi.fn(() => (injected.tmp !== '' ? injected.tmp : original.tmpdir())),
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof NodeFs>();
  return {
    ...original,
    unlinkSync: ((target: NodeFs.PathLike) => {
      if (injected.failPath !== '' && String(target) === injected.failPath) {
        throw Object.assign(new Error(injected.failCode + ': injected'), { code: injected.failCode });
      }
      return original.unlinkSync(target);
    }) as typeof original.unlinkSync,
  };
});

import * as os from 'node:os';

import { PI_EXTENSION_SCRIPT } from '../src/bridges/pi.js';
import { MATERIALIZE_SHRUNK_IMAGE_JS } from '../src/bridges/shrink_block.js';

const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

/** Extracts the sweep from an emitted script and binds it to this test's fs/os/path, so the real emitted text runs. */
function sweepFrom(source: string): () => void {
  const start = source.indexOf('const MATERIALIZED_SHRINK_MAX_AGE_MS');
  const end = source.indexOf('function materializeShrunkImage');
  if (start === -1 || end === -1) throw new Error('sweep markers not found in emitted script');
  const body = transformSync(source.slice(start, end), { loader: 'ts' }).code;
  return new Function('fs', 'os', 'path', body + '\nreturn pruneMaterializedShrinks;')(fs, os, path) as () => void;
}

let stderr: string[];
let stderrSpy: ReturnType<typeof vi.spyOn>;
let scratch: string;
let oldShrink: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shrink-sweep-'));
  injected.tmp = scratch;
  injected.failPath = '';
  injected.failCode = 'EPERM';
  oldShrink = path.join(scratch, 'token-goat-shrink-' + crypto.randomUUID() + '.png');
  fs.writeFileSync(oldShrink, 'x');
  const past = (Date.now() - TWO_HOURS_MS) / 1000;
  fs.utimesSync(oldShrink, past, past);
  stderr = [];
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  stderrSpy.mockRestore();
  injected.tmp = '';
  injected.failPath = '';
  fs.rmSync(scratch, { recursive: true, force: true });
});

const emitters: Array<[string, string]> = [
  ['shrink_block (copilot shim and openclaw)', MATERIALIZE_SHRUNK_IMAGE_JS],
  ['pi extension', PI_EXTENSION_SCRIPT],
];

describe.each(emitters)('%s sweep reports a failed removal and carries on', (_name, source) => {
  it('reports an unlink that fails with EPERM on stderr and does not throw', () => {
    injected.failPath = oldShrink;
    const prune = sweepFrom(source);
    expect(() => prune()).not.toThrow();
    const report = stderr.join('');
    expect(report).toContain(oldShrink);
    expect(report).toContain('EPERM');
    expect(report).toContain('the sweep carries on');
  });

  it('stays silent when the file is already gone', () => {
    injected.failPath = oldShrink;
    injected.failCode = 'ENOENT';
    const prune = sweepFrom(source);
    prune();
    expect(stderr.join('')).not.toContain('could not clean up');
  });
});
