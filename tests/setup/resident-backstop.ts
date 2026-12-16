// Vitest's resident memory varies by host and load, so the 1 GiB default would retire test loops at random.
if (!process.env['TG_WORKER_MAX_RSS_BYTES']) {
  process.env['TG_WORKER_MAX_RSS_BYTES'] = String(Number.MAX_SAFE_INTEGER)
}

// Idle exit for worker daemons a test starts; a run killed before afterEach cannot stop them.
export const TEST_WORKER_IDLE_EXIT_MS = 1_200_000
