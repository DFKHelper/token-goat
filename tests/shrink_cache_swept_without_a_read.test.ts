import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdCleanCache, cmdPruneCache } from '../src/cache_session_commands.js';
import { closeAllDbs } from '../src/db.js';
import { pruneShrinkCacheDir, shrinkCacheDirIn, SHRINK_CACHE_MAX_AGE_MS, SHRINK_CACHE_MAX_BYTES } from '../src/shrink_temp_copies.js';
import { runWorkerLoop } from '../src/worker.js';

// Provenance: HAND-DERIVED. Ages and sizes are chosen against the limits exported by the module, with mtimes set through fs.utimesSync; the folder holds only files the test creates in a scratch directory.
const HOUR = 60 * 60 * 1000;
let dir = '';
let outside = '';

function put(name: string, bytes: number, ageMs: number, now: number, where: string = dir): string {
  const full = path.join(where, name);
  fs.writeFileSync(full, Buffer.alloc(bytes, 1));
  const t = (now - ageMs) / 1000;
  fs.utimesSync(full, t, t);
  return full;
}

beforeEach(() => {
  outside = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-shrinkcache-'));
  dir = path.join(outside, 'image_shrink_cache');
  fs.mkdirSync(dir);
});
afterEach(() => {
  fs.rmSync(outside, { recursive: true, force: true });
});

describe('pruneShrinkCacheDir', () => {
  it('removes a copy older than the age limit with no image Read', () => {
    const now = Date.now();
    const old = put('token-goat-shrink-old.jpg', 10, SHRINK_CACHE_MAX_AGE_MS + HOUR, now);
    expect(pruneShrinkCacheDir(dir, now)).toBe(1);
    expect(fs.existsSync(old)).toBe(false);
  });

  it('leaves a fresh copy, an unprefixed file and a file outside the folder alone', () => {
    const now = Date.now();
    const fresh = put('token-goat-shrink-fresh.jpg', 10, HOUR, now);
    const other = put('notes.txt', 10, SHRINK_CACHE_MAX_AGE_MS + HOUR, now);
    const elsewhere = put('token-goat-shrink-elsewhere.jpg', 10, SHRINK_CACHE_MAX_AGE_MS + HOUR, now, outside);
    expect(pruneShrinkCacheDir(dir, now)).toBe(0);
    for (const f of [fresh, other, elsewhere]) expect(fs.existsSync(f)).toBe(true);
  });

  it('never follows or removes a link inside the folder', () => {
    const now = Date.now();
    const target = put('token-goat-shrink-target.jpg', 10, SHRINK_CACHE_MAX_AGE_MS + HOUR, now, outside);
    const link = path.join(dir, 'token-goat-shrink-link.jpg');
    let linked = true;
    try {
      fs.symlinkSync(target, link);
    } catch {
      linked = false; // no symlink right on this host: only the target is checked
    }
    expect(pruneShrinkCacheDir(dir, now)).toBe(0);
    if (linked) expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(target)).toBe(true);
  });

  it('cuts the oldest first once the folder is over the size cap', () => {
    const now = Date.now();
    const third = Math.floor(SHRINK_CACHE_MAX_BYTES / 3) + 1;
    const oldest = put('token-goat-shrink-a.jpg', third, 3 * HOUR, now);
    const middle = put('token-goat-shrink-b.jpg', third, 2 * HOUR, now);
    const newest = put('token-goat-shrink-c.jpg', third, HOUR, now);
    expect(pruneShrinkCacheDir(dir, now)).toBe(1);
    expect(fs.existsSync(oldest)).toBe(false);
    expect(fs.existsSync(middle)).toBe(true);
    expect(fs.existsSync(newest)).toBe(true);
  });

  it('answers 0 for a missing folder', () => {
    expect(pruneShrinkCacheDir(path.join(outside, 'nope'), Date.now())).toBe(0);
  });
});

describe('the shipping callers reach the shrink cache sweep', () => {
  function plantInHome(): { home: string; old: string; fresh: string } {
    const home = path.join(outside, 'home');
    const cache = shrinkCacheDirIn(home);
    fs.mkdirSync(cache, { recursive: true });
    const now = Date.now();
    return {
      home,
      old: put('token-goat-shrink-old.jpg', 10, SHRINK_CACHE_MAX_AGE_MS + HOUR, now, cache),
      fresh: put('token-goat-shrink-new.jpg', 10, HOUR, now, cache),
    };
  }

  it('the worker housekeeping pass removes an old copy with no image Read', async () => {
    const { home, old, fresh } = plantInHome();
    const prior = process.env['TOKEN_GOAT_HOME'];
    process.env['TOKEN_GOAT_HOME'] = home;
    const data = path.join(outside, 'data');
    fs.mkdirSync(data);
    try {
      let ticks = 0;
      await runWorkerLoop(data, 2000, () => ticks++ > 0);
    } finally {
      if (prior === undefined) delete process.env['TOKEN_GOAT_HOME'];
      else process.env['TOKEN_GOAT_HOME'] = prior;
      closeAllDbs();
    }
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it('clean-cache and prune-cache include the folder', () => {
    const { home, old, fresh } = plantInHome();
    const prior = process.env['TOKEN_GOAT_HOME'];
    process.env['TOKEN_GOAT_HOME'] = home;
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      cmdCleanCache({ json: true });
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
      cmdPruneCache({ maxAgeHours: '0', json: true });
      expect(fs.existsSync(fresh)).toBe(false);
    } finally {
      write.mockRestore();
      if (prior === undefined) delete process.env['TOKEN_GOAT_HOME'];
      else process.env['TOKEN_GOAT_HOME'] = prior;
    }
  });
});
