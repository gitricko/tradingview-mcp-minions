/**
 * CLI one-shot exit regression — the `tv <command>` process must terminate
 * by itself after writing its result, on every command path, without an
 * external `timeout` kill.
 *
 * Regression: the success path in the router's execute() never called
 * disconnect(), so the CDP WebSocket stayed open after the result printed
 * and the event loop never drained — every one-shot `tv status`,
 * `tv data boxes`, etc. hung until an external SIGTERM (exit 124). The
 * error path's force-exit backstop was also unref'd, so it could never
 * fire when it was needed. Both are fixed in src/cli/router.js.
 *
 * Runs fully offline against a stub CDP server (node:http + ws — ws is
 * chrome-remote-interface's own WebSocket impl, so it is always present):
 * the stub speaks just enough of the DevTools endpoint protocol for the
 * real chrome-remote-interface client to connect, evaluate, and close.
 *
 * Run: node --test tests/cli_exit.test.js
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const WebSocket = require_('ws');

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, '..', 'src', 'cli', 'index.js');

// Hard bound for the CDP success paths: a clean exit must come from the
// event loop draining naturally (CDP closed), NOT from any backstop timer.
// The old leak hung FOREVER (unref'd backstop could not fire, socket never
// closed), so this bound separates "fixed" from "hung" unambiguously.
// Success-path headroom for slow CI machines.
const EXIT_BOUND_MS = 2500;
// The error path (handleError -> exit()) closes CDP and force-exits on a
// ref'd 3s backstop ONLY if non-stdio handles remain after teardown (an
// unref'd timer can't hold the loop open — the old backstop never fired).
// The bound must sit above the connect-retry budget (5 attempts with
// backoff on a dead endpoint: ~15s worst case) plus the backstop window.
const ERROR_EXIT_BOUND_MS = 25000;

const CHART_TARGET_URL = 'https://www.tradingview.com/chart/STUBTEST/';

/**
 * Minimal DevTools endpoint stub: /json/list for target discovery plus a
 * WebSocket that answers Runtime.evaluate / domain disable / Emulation with
 * canned replies. chrome-remote-interface (the real library) drives it.
 */
async function startStubCdp() {
  const server = http.createServer((req, res) => {
    // chrome-remote-interface fetches /json/protocol to learn the command
    // domains before it will open the WebSocket. A 404 here makes it retry
    // the whole discovery loop forever, so answer it with a minimal stub.
    // Domain entries key off `domain` (not `name`) — see the library's
    // api.prepare(); only the commands our code path touches are listed.
    if (req.url.startsWith('/json/protocol')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '1.3', domains: [
        { domain: 'Runtime', commands: [{ name: 'evaluate' }, { name: 'disable' }] },
        { domain: 'Page', commands: [{ name: 'disable' }] },
        { domain: 'DOM', commands: [{ name: 'disable' }] },
        { domain: 'Console', commands: [{ name: 'disable' }] },
        { domain: 'Log', commands: [{ name: 'disable' }] },
        { domain: 'Inspector', commands: [{ name: 'disable' }] },
        { domain: 'Emulation', commands: [{ name: 'setFocusEmulationEnabled' }] },
      ] }));
      return;
    }
    if (req.url.startsWith('/json/list') || req.url.startsWith('/json')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{
        id: 'stub-target-1',
        type: 'page',
        title: 'Stub chart',
        url: CHART_TARGET_URL,
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/devtools/page/stub-target-1`,
      }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocket.Server({ server });
  let nextId = 1;
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (typeof msg.id !== 'number') return; // notifications: ignore
      let result = {};
      if (msg.method === 'Runtime.evaluate') {
        // Pick the canned reply by what the page-side expression reads.
        // returnByValue serializes it as a CDP RemoteObject; connection.
        // evaluate() unwraps result.result.value to a plain value.
        const expr = String(msg.params?.expression || '');
        if (expr.includes('location.href')) {
          // healthCheck's chart-state read
          result = { result: { type: 'object', value: {
            url: CHART_TARGET_URL,
            title: 'Stub chart',
            symbol: 'STUB',
            resolution: '5',
            chartType: 1,
            apiAvailable: true,
          } } };
        } else {
          // Graphics probes (dwgboxes/dwglines/…) expect an array of studies.
          result = { result: { type: 'array', value: [] } };
        }
      }
      // Everything else (Runtime.disable, Page.disable, Emulation.*, ...):
      // empty success result is fine for the stub.
      ws.send(JSON.stringify({ id: msg.id, result }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    async close() {
      wss.clients.forEach((c) => c.terminate());
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Run the real CLI as a subprocess and observe whether it exits by itself
 * within boundMs — no external timeout kill. Resolves
 * { exitCode, stdout, stderr, timedOut }.
 */
function runCli(args, { env = {}, input = null, boundMs = EXIT_BOUND_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, boundMs);

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut });
    });

    if (input !== null) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** Grab an ephemeral port and immediately close the listener, so a connect
 * to it is a guaranteed instant ECONNREFUSED (a real closed-port failure,
 * not the URL-parser "bad port" rejection small/odd ports can trigger). */
function closedPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

describe('CLI one-shot exit (regression)', () => {
  let stub;
  let deadPort;

  before(async () => {
    stub = await startStubCdp();
    deadPort = await closedPort();
  });

  after(async () => {
    if (stub) await stub.close();
  });

  const stubEnv = () => ({
    TV_CDP_HOST: '127.0.0.1',
    TV_CDP_PORT: String(stub.port),
  });

  it('`tv status` exits by itself with the CDP WebSocket open', async () => {
    const { exitCode, stdout, timedOut } = await runCli(['status'], { env: stubEnv() });
    assert.equal(timedOut, false, 'CLI hung past the exit bound — the leak is back');
    assert.equal(exitCode, 0);
    const body = JSON.parse(stdout);
    assert.equal(body.success, true);
    assert.equal(body.chart_symbol, 'STUB');
  });

  it('`tv data boxes` exits by itself on the success path', async () => {
    // The stub answers every evaluate with the health state; getPineBoxes
    // will find no drawings and return an empty result — that is fine, the
    // point is the process exits by itself after printing it.
    const { exitCode, stdout, timedOut } = await runCli(['data', 'boxes'], { env: stubEnv() });
    assert.equal(timedOut, false, 'CLI hung past the exit bound — the leak is back');
    assert.equal(exitCode, 0);
    assert.doesNotThrow(() => JSON.parse(stdout));
  });

  it('error path against a dead endpoint exits by itself (exit 2, not a hang)', async () => {
    const startedAt = Date.now();
    const { exitCode, stderr, timedOut } = await runCli(['status'], {
      // An ephemeral port we just closed: fetch gets an instant, real
      // ECONNREFUSED — the dead-endpoint path the old CLI also hit.
      env: { TV_CDP_HOST: '127.0.0.1', TV_CDP_PORT: String(deadPort) },
      boundMs: ERROR_EXIT_BOUND_MS,
    });
    assert.equal(timedOut, false, 'error path hung — the ref\'d backstop or drain is broken');
    assert.equal(exitCode, 2);
    const body = JSON.parse(stderr);
    assert.equal(body.success, false);
    assert.match(body.error, /CDP connection failed/);
    // The failure message must be a real connection refusal, not the URL
    // parser rejecting the port — otherwise the test never exercised the
    // dead-endpoint path it claims to.
    assert.match(body.error, /ECONNREFUSED/);
    // Pins the ref'd-backstop improvement: exit() arms the force-exit
    // backstop only when handles remain, so a cleanly-torn-down error exit
    // must NOT sit through the 3s backstop window on top of the ~15s
    // retry budget. Without the conditional arm this lands >=18s.
    const elapsed = Date.now() - startedAt;
    assert.ok(
      elapsed < 18000,
      `error exit took ${elapsed}ms — looks like the 3s backstop fired instead of a clean drain`,
    );
  });

  it('`tv --help` exits by itself', async () => {
    const { exitCode, stdout, timedOut } = await runCli(['--help'], { env: stubEnv() });
    assert.equal(timedOut, false);
    assert.equal(exitCode, 0);
    assert.match(stdout, /Usage: tv/);
  });

  it('offline path (pine analyze, no CDP at all) exits by itself', async () => {
    const source = '//@version=6\nindicator("t")\nplot(close)';
    const { exitCode, stdout, timedOut } = await runCli(['pine', 'analyze'], {
      env: stubEnv(),
      input: source,
    });
    assert.equal(timedOut, false);
    assert.equal(exitCode, 0);
    assert.equal(JSON.parse(stdout).success, true);
  });
});