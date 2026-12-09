/**
 * NODE_OPTIONS preload for the CLI exit-latency regression test.
 *
 * Stamps the wall clock right after this module loads (which happens after
 * Node startup but before the CLI's own modules are imported) and again at
 * process exit, printing the window to stderr as `__exitWindowMs=<n>`.
 *
 * Measuring the exit window this way — load -> exit — deliberately EXCLUDES
 * Node startup and CLI import time, so a busy CI runner that takes >500ms
 * merely to launch the process cannot fail the test (Greptile P2 finding on
 * PR #24). The window that IS measured still contains everything the 500ms
 * disconnect-bound timer in src/cli/router.js execute() can hold the loop
 * open for, which is the behavior under test.
 *
 * Loaded via NODE_OPTIONS="--import <this file>"; safe for any Node process
 * (it writes one stderr line at exit and never alters exit codes).
 */

import { writeSync } from 'node:fs';

const tLoad = performance.now();

process.on('exit', () => {
  const window = Math.round(performance.now() - tLoad);
  // process.on('exit') handlers run synchronously; console.error to a pipe
  // can be asynchronous, so write through fd 2 directly.
  try {
    writeSync(2, `__exitWindowMs=${window}\n`);
  } catch {
    // stderr unavailable — nothing else we can do.
  }
});
