/**
 * CLI one-shot exit regression — the `tv <command>` process must terminate
 * by itself after writing its result, on every command path, without an
 * external `timeout` kill.
 *
 * Regression: the success path in the router's execute() never called
 * disconnect(), so the CDP WebSocket stayed open after the result printed
 * and the event loop never drained — every one-shot `tv status`,
 * `tv data boxes`, etc. hung until an external SIGTERM (exit 124). The
 * error path armed an unref'd 3s force-exit backstop. unref() does NOT
 * prevent the timer from firing — it only stops the timer from keeping
 * the event loop alive. The old bug chain: the leaked CDP WebSocket kept
 * the loop alive, which also kept the unref'd timer alive, so the timer
 * DID fire after 3s and process.exit(code) ran — but only after 3s, and
 * process.exit from a loop with open handles raced libuv's handle teardown
 * on Windows, producing the crash the comments describe. Both are fixed
 * in src/cli/router.js: execute() now awaits disconnect() so the loop
 * drains naturally; exit() arms a REF'D backstop only when non-stdio
 * handles remain.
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
// The old leak hung FOREVER (disconnect() was never called on success path,
// CDP WebSocket stayed open, loop never drained), so this bound separates
// "fixed" from "hung" unambiguously. Success-path headroom for slow CI machines.
const EXIT_BOUND_MS = 2500;
// The error path (handleError -> exit()) closes CDP and force-exits on a
// ref'd 3s backstop ONLY if non-stdio handles remain after teardown.
// The old code's unref'd timer DID fire (unref only stops the timer from
// keeping the loop alive, not from firing), but it fired after 3s while the
// leaked WebSocket kept the loop alive — process.exit from a loop with open
// handles raced libuv on Windows. The fix: close real handles (disconnect)
// so loop drains naturally; arm a REF'D backstop only when handles remain.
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
 *
 * The child env is built from a CLEAN BASE with only the explicitly
 * provided `env` overlay — no TV_* / TV_MCP_* variables leak from the
 * developer's shell into the test process. A leaked TV_MCP_TARGET_FILTER
 * would exclude the stub chart target and break the offline test. Any
 * TV_CDP_HOST/PORT from the outer env would point at a real endpoint.
 */
function runCli(args, { env = {}, input = null, boundMs = EXIT_BOUND_MS } = {}) {
  return new Promise((resolve) => {
    // Strip all TV_* / TV_MCP_* vars from the parent env so offline tests
    // never depend on local TradingView settings. Only the explicitly
    // passed `env` overlay is applied.
    const cleanEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!/^TV_/.test(k)) cleanEnv[k] = v;
    }
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...cleanEnv, ...env },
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

  it('`tv status` exits by itself even when disconnect disable/close replies are withheld (bounded cleanup)', async () => {
    // A stub that answers the health evaluate but NEVER answers the
    // Runtime.disable / Page.disable / Emulation.setFocusEmulationEnabled
    // calls from disconnect(). The CLI must still exit within EXIT_BOUND_MS
    // because execute() bounds the disconnect() wait with Promise.race.
    const slowServer = http.createServer((req, res) => {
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
      if (req.url.startsWith('/json')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ id: 'slow-target-1', type: 'page', title: 'Slow chart',
          url: CHART_TARGET_URL,
          webSocketDebuggerUrl: `ws://127.0.0.1:${slowServer.address().port}/devtools/page/slow-target-1` }]));
        return;
      }
      res.writeHead(404); res.end();
    });
    const slowWss = new WebSocket.Server({ server: slowServer });
    slowWss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (typeof msg.id !== 'number') return;
        // Answer the health evaluate AND the Emulation call from connect(),
        // but ignore all disable/close calls from disconnect().
        if (msg.method === 'Runtime.evaluate') {
          ws.send(JSON.stringify({ id: msg.id, result: {
            result: { type: 'object', value: { url: CHART_TARGET_URL, title: 'Slow chart', symbol: 'STUB', resolution: '5', chartType: 1, apiAvailable: true } }
          }}));
        } else if (msg.method === 'Emulation.setFocusEmulationEnabled') {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        }
        // Runtime.disable, Page.disable, etc.: intentionally NOT answered.
      });
    });
    await new Promise(r => slowServer.listen(0, '127.0.0.1', r));
    const slowPort = slowServer.address().port;
    try {
      const { exitCode, stdout, timedOut } = await runCli(['status'], {
        env: { TV_CDP_HOST: '127.0.0.1', TV_CDP_PORT: String(slowPort) },
      });
      assert.equal(timedOut, false, 'CLI hung on silent disconnect — bounded cleanup failed');
      assert.equal(exitCode, 0);
      assert.equal(JSON.parse(stdout).success, true);
    } finally {
      slowWss.clients.forEach(c => c.terminate());
      await new Promise(r => slowWss.close(r));
      await new Promise(r => slowServer.close(r));
    }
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
    // Pins the conditional-backstop improvement: exit() arms the force-exit
    // backstop only when non-stdio handles remain after disconnect(). A
    // cleanly-torn-down error exit must NOT sit through the 3s backstop
    // window on top of the ~15s retry budget — it drains immediately.
    // (The old unref'd timer DID fire after 3s, but process.exit from a
    // loop with the leaked WebSocket open raced libuv on Windows.)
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

  it('clean no-CDP commands exit FAST — the leftover race timer cannot hold the loop 500ms', async () => {
    // Exit-LATENCY regression (Greptile P2 on PR #24): the 500ms
    // disconnect-bound timer in execute() is ref'd, so if it is left
    // pending after Promise.race settles on a fast disconnect(), EVERY
    // clean command — even ones that never open CDP — pays a 500ms floor
    // before the loop drains. The timer is now cleared as soon as the race
    // settles, so these commands must exit well under that floor.
    //
    // The latency window is measured in the PARENT, not by a child-side
    // preload (Greptile P2): an in-child clock starting at module load
    // still includes CLI import time, which on a busy runner can exceed
    // 500ms and fail the test even with the timer bug fixed. Instead the
    // parent stamps its wall clock when the CLI's result JSON has arrived
    // on stdout and again when the child closes; the measured
    // result-printed -> exit window is pure post-result exit-drain latency,
    // immune to Node startup and import time.
    // A discriminating check, not a flaky one — observed on this machine
    // with the test itself: the unfixed code (clearTimeout removed) took
    // 510ms on this window and the assertion failed; the fixed code takes
    // ~10-40ms.
    const source = '//@version=6\nindicator("t")\nplot(close)';
    const cleanEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!/^TV_/.test(k)) cleanEnv[k] = v;
    }
    const child = spawn(process.execPath, [CLI, 'pine', 'analyze'], {
      env: { ...cleanEnv, ...stubEnv() },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let tResultPrinted = null;
    child.stdout.on('data', (d) => {
      stdout += d;
      // The success result is a single JSON blob ending in a closing
      // brace; once it has fully arrived, the CLI has finished its work
      // and only the exit drain is left to measure.
      if (tResultPrinted === null && /\}\s*$/.test(stdout)) {
        tResultPrinted = performance.now();
      }
    });
    child.stderr.on('data', (d) => { stderr += d; });
    const { exitCode, timedOut } = await new Promise((resolve) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, 10000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code, timedOut });
      });
      child.stdin.end(source);
    });
    assert.equal(timedOut, false, 'CLI child timed out');
    assert.equal(exitCode, 0, `CLI failed: ${stderr}`);
    assert.ok(tResultPrinted !== null, 'never observed the result JSON on stdout');
    const drainMs = Math.round(performance.now() - tResultPrinted);
    assert.ok(
      drainMs < 500,
      `post-result exit drain took ${drainMs}ms — the 500ms race timer is still holding the loop open`,
    );
  });
});