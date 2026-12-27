import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import Database from '../src/sqlite_driver.js';
import {
  clearSharedSessionValues,
  deleteSharedSessionValue,
  getSharedSessionValue,
  listSharedSessionValues,
  setSharedSessionValue,
} from '../src/session_store.js';
import { getSharedMemoryDb, sharedMemoryDigest } from '../src/shared_memory_db.js';

describe('shared memory registry', () => {
  const sessionIds: string[] = [];

  const createSessionId = (): string => {
    const value = `shared-memory-${randomUUID()}`;
    sessionIds.push(value);
    return value;
  };

  afterEach(() => {
    for (const sessionId of sessionIds.splice(0)) clearSharedSessionValues(sessionId);
  });

  it('shares values between a parent session and agent-salted children, but not other sessions', () => {
    const sessionId = createSessionId();
    const firstAgent = `${sessionId}:agent:agent-one`;
    const nestedAgent = `${firstAgent}:agent:agent-two`;
    const otherSession = createSessionId();

    const entry = setSharedSessionValue(firstAgent, 'architecture.database', 'Use SQLite WAL.');

    expect(getSharedSessionValue(sessionId, 'architecture.database')).toEqual(entry);
    expect(getSharedSessionValue(nestedAgent, 'architecture.database')).toEqual(entry);
    expect(getSharedSessionValue(otherSession, 'architecture.database')).toBeNull();
  });

  it('upserts values, filters lists by prefix, and supports deletion and clearing', () => {
    const sessionId = createSessionId();
    const apiKey = 'architecture.api.shape';
    const dependencyKey = 'dependencies.sqlite';

    setSharedSessionValue(sessionId, apiKey, 'First shape.');
    const updated = setSharedSessionValue(sessionId, apiKey, 'Updated shape.');
    setSharedSessionValue(sessionId, dependencyKey, 'better-sqlite3');

    expect(getSharedSessionValue(sessionId, apiKey)).toEqual(updated);
    expect(listSharedSessionValues(sessionId, { prefix: 'architecture.' })).toHaveLength(1);
    expect(listSharedSessionValues(sessionId, { prefix: '' })).toHaveLength(2);
    expect(listSharedSessionValues(sessionId, { prefix: 'architecture.' })[0]).toMatchObject({
      key: apiKey,
      value: 'Updated shape.',
    });
    expect(listSharedSessionValues(sessionId, { limit: 1 })).toHaveLength(1);
    expect(deleteSharedSessionValue(sessionId, apiKey)).toBe(true);
    expect(deleteSharedSessionValue(sessionId, apiKey)).toBe(false);
    expect(clearSharedSessionValues(sessionId)).toBe(1);
    expect(listSharedSessionValues(sessionId)).toEqual([]);
  });

  it('shares committed values across independent SQLite connections', () => {
    const sessionId = createSessionId();
    const key = 'architecture.storage';
    setSharedSessionValue(sessionId, key, 'written through the registry');

    const secondConnection = new Database(getSharedMemoryDb().name);
    try {
      const row = secondConnection.prepare(`
        SELECT value
        FROM shared_session_values
        WHERE session_hash = ? AND key_hash = ?
      `).get(sharedMemoryDigest(sessionId), sharedMemoryDigest(key)) as { value: string } | undefined;
      expect(row?.value).toBe('written through the registry');

      secondConnection.prepare(`
        UPDATE shared_session_values
        SET value = ?
        WHERE session_hash = ? AND key_hash = ?
      `).run('written through another connection', sharedMemoryDigest(sessionId), sharedMemoryDigest(key));
      expect(getSharedSessionValue(sessionId, key)?.value).toBe('written through another connection');
    } finally {
      secondConnection.close();
    }
  });

  it('redacts both key labels and values before persisting session context', () => {
    const sessionId = createSessionId();
    const secret = `ghp_${'a'.repeat(36)}`;
    const key = `api.${secret}`;
    const entry = setSharedSessionValue(sessionId, key, `Token: ${secret}`);

    expect(entry.key).not.toContain(secret);
    expect(entry.value).not.toContain(secret);

    const row = getSharedMemoryDb().prepare(`
      SELECT key_display, value
      FROM shared_session_values
      WHERE session_hash = ? AND key_hash = ?
    `).get(sharedMemoryDigest(sessionId), sharedMemoryDigest(key)) as { key_display: string; value: string } | undefined;
    expect(row).toBeDefined();
    expect(JSON.stringify(row)).not.toContain(secret);
  });

  it('rejects invalid bounded inputs and safely handles SQL-shaped keys', () => {
    const sessionId = createSessionId();
    const sqlShapedKey = "name'); DROP TABLE shared_session_values;--";

    setSharedSessionValue(sessionId, sqlShapedKey, 'still stored');
    expect(getSharedSessionValue(sessionId, sqlShapedKey)?.value).toBe('still stored');
    expect(() => getSharedSessionValue(':agent:missing-parent', 'key')).toThrow();
    expect(() => setSharedSessionValue(sessionId, '  ', 'value')).toThrow();
    expect(() => setSharedSessionValue(sessionId, 'large', 'x'.repeat(32_001))).toThrow();
    expect(() => listSharedSessionValues(sessionId, { limit: 0 })).toThrow();

    expect(getSharedMemoryDb().prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?')
      .get('table', 'shared_session_values')).toBeDefined();
  });
});
