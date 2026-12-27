import { afterEach } from 'vitest';

// Captured before any spec installs fake timers, which would otherwise never fire it.
const realSetImmediate = setImmediate;

// Vitest tracks mocks through WeakRefs, and V8 keeps a WeakRef's target alive until the event loop turns.
// Specs that only await resolved promises never turn it, so every test's mocks pile up (about 12 MB per
// `newTestService`) until the worker runs out of heap. Turn it once per test.
afterEach(() => new Promise<void>((resolve) => void realSetImmediate(resolve)));
