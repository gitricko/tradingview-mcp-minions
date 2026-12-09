/**
 * CLI command router using node:util parseArgs.
 * Zero dependencies — uses only Node.js built-ins.
 */
import { parseArgs } from 'node:util';
import { disconnect } from '../connection.js';

/**
 * Exit the CLI cleanly. process.exit() abruptly races libuv's async handle
 * teardown on Windows — undici (Node's fetch, used by `pine check`) and the
 * CDP WebSocket both trip
 *   Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c
 * crashing with a nonzero code even after the command already reported its
 * result. Set the exit code, close CDP, and let the loop drain naturally.
 * The old code armed an unref'd 3s force-exit backstop. unref() does NOT
 * prevent the timer from firing — it only stops the timer itself from
 * keeping the event loop alive. The actual bug chain was: the leaked CDP
 * WebSocket kept the loop alive, which also kept the unref'd timer alive, so
 * the timer DID fire after 3s and process.exit(code) ran — but only after
 * 3s, and process.exit from a loop with open handles raced libuv's handle
 * teardown on Windows, producing the crash above. The fix: close the real
 * handles (disconnect()) so the loop drains naturally; arm a REF'D backstop
 * only when non-stdio handles remain, so it genuinely fires if something is
 * still stuck.
 */
async function exit(code) {
  process.exitCode = code;
  try { await disconnect(); } catch { /* already closed */ }
  // Force-exit backstop, armed ONLY when non-stdio handles remain after
  // disconnect(). ref() is deliberate: an unref'd timer cannot by itself
  // keep the event loop open, so when it IS the only remaining handle the
  // process exits before it ever matters. The old code's unref'd timer was
  // kept alive by the leaked CDP WebSocket instead — it DID fire at 3s, and
  // process.exit(code) from a loop with open handles raced libuv's teardown
  // on Windows (the crash described above), so unbounded it is not a
  // backstop at all except in the success path where nothing is leaked.
  // Arming a ref'd timer only when handles remain means a clean teardown
  // (only stdio pipes left) skips it entirely and drains immediately, while
  // a genuinely stuck handle is force-exited with the real code after 3s.
  const remaining = process.getActiveResourcesInfo().filter((r) => r !== 'PipeWrap');
  if (remaining.length > 0) {
    setTimeout(() => process.exit(code), 3000);
  }
}

/** @type {Map<string, { description: string, options?: object, handler: Function, subcommands?: Map<string, object> }>} */
const commands = new Map();

export function register(name, config) {
  commands.set(name, config);
}

function printHelp() {
  console.log('Usage: tv <command> [options]\n');
  console.log('Commands:');
  const maxLen = Math.max(...[...commands.keys()].map(k => k.length));
  for (const [name, cmd] of commands) {
    if (cmd.subcommands) {
      const subs = [...cmd.subcommands.keys()].join(', ');
      console.log(`  ${name.padEnd(maxLen + 2)}${cmd.description}  [${subs}]`);
    } else {
      console.log(`  ${name.padEnd(maxLen + 2)}${cmd.description}`);
    }
  }
  console.log('\nRun "tv <command> --help" for command-specific options.');
  console.log('\nDISCLAIMER');
  console.log('  Not affiliated with TradingView Inc. or Anthropic, PBC.');
  console.log('  Use subject to TradingView\'s Terms of Use: tradingview.com/policies');
}

function printCommandHelp(name, cmd) {
  if (cmd.subcommands) {
    console.log(`Usage: tv ${name} <subcommand> [options]\n`);
    console.log('Subcommands:');
    for (const [sub, subConf] of cmd.subcommands) {
      console.log(`  ${sub.padEnd(12)}${subConf.description}`);
    }
  } else {
    console.log(`Usage: tv ${name} [options]\n`);
    console.log(cmd.description);
  }
  const opts = cmd.options || {};
  if (Object.keys(opts).length > 0) {
    console.log('\nOptions:');
    for (const [k, v] of Object.entries(opts)) {
      const flag = v.short ? `-${v.short}, --${k}` : `    --${k}`;
      console.log(`  ${flag.padEnd(20)}${v.description || ''}`);
    }
  }
}

/**
 * Shield leading-hyphen-digit positionals (e.g. indicator names like
 * "-4 CB Model Indicator") from parseArgs, which would parse `-4` as a
 * short flag. Inserts `--` before the first such arg unless the caller
 * already supplied one. Safe because no command defines a `-N` flag —
 * all our short options are `-<letter>`.
 *
 * `valueFlags` (optional Set of bare option names, e.g. `time_zone`):
 * when a leading-hyphen-digit arg is the VALUE of a preceding long option
 * that takes a string value (`--time_zone -5`), parseArgs (strict:false)
 * consumes it as that option's value, so it must NOT be shielded. Long
 * options absent from the set (e.g. boolean flags) never consume a value,
 * so a `-N` token after them is still a positional and still shielded —
 * the legacy behavior.
 */
export function shieldNegativePositionals(args, valueFlags) {
  if (args.includes('--')) return args;
  // Skip when the leading-hyphen-digit arg is the VALUE of a preceding
  // short flag (e.g. `tv replay start -d -7d` — here `-7d` is the date,
  // not a positional). Without this carve-out, inserting `--` between
  // `-d` and `-7d` decays `-d` into a boolean flag and loses the value.
  // We can't tell from here whether the short flag expects a value, so
  // be conservative: any bare `-<letter>` immediately before defers.
  // Same idea for long options in `valueFlags`: `--time_zone -5` must
  // reach the parser intact, otherwise the value is lost to a synthetic
  // `--` boundary and the option parses empty (the old mis-parse that
  // surfaced as the confusing "`to` must be greater than `from`" error
  // on `frame --time_zone -5`).
  const valueSet = valueFlags ? new Set(valueFlags) : null;
  const idx = args.findIndex((a, i) => {
    if (!/^-\d/.test(a)) return false;
    const prev = args[i - 1];
    if (prev && /^-[a-zA-Z]$/.test(prev)) return false;
    if (valueSet && prev && /^--[a-zA-Z][\w-]*$/.test(prev) && valueSet.has(prev.slice(2))) return false;
    return true;
  });
  if (idx === -1) return args;
  return [...args.slice(0, idx), '--', ...args.slice(idx)];
}

/**
 * The bare names of the string-typed options of a command config — the
 * long options that consume the next token as their value, i.e. the ones
 * whose `-N`-looking values must not be shielded. Subcommand options are
 * included so shielded `run()`/`runOnce()` paths work for nested commands.
 */
function valueFlagNames(config) {
  const names = new Set();
  const collect = (cfg) => {
    for (const [k, v] of Object.entries((cfg && cfg.options) || {})) {
      if (v && v.type !== 'boolean') names.add(k);
    }
  };
  collect(config);
  if (config && config.subcommands) {
    for (const sub of config.subcommands.values()) collect(sub);
  }
  return names;
}

/**
 * Execute a single command and return its result (no process.exit, no
 * stdout JSON write). Used by `tv repl` so one CDP client can be reused
 * across many commands without per-invocation reconnect overhead — the
 * IDEAS line 211-219 batch-sweep speedup.
 *
 * Throws on parse errors / handler errors; caller is responsible for
 * formatting + writing.
 */
export async function runOnce(rawArgs) {
  const cmd0 = commands.get(rawArgs[0]);
  const sub0 = cmd0 && cmd0.subcommands ? cmd0.subcommands.get(rawArgs[1]) : null;
  const args = shieldNegativePositionals(rawArgs, valueFlagNames(sub0 || cmd0));
  if (args.length === 0) throw new Error('Empty command');

  const cmdName = args[0];
  const cmd = commands.get(cmdName);
  if (!cmd) throw new Error(`Unknown command: ${cmdName}`);

  if (cmd.subcommands) {
    const subName = args[1];
    if (!subName) throw new Error(`Subcommand required for ${cmdName}`);
    const sub = cmd.subcommands.get(subName);
    if (!sub) throw new Error(`Unknown subcommand: ${cmdName} ${subName}`);
    const { values, positionals } = parseArgs({
      args: args.slice(2),
      options: { help: { type: 'boolean', short: 'h' }, ...(sub.options || {}) },
      allowPositionals: true,
      strict: false,
    });
    return await sub.handler(values, positionals);
  }

  const { values, positionals } = parseArgs({
    args: args.slice(1),
    options: { help: { type: 'boolean', short: 'h' }, ...(cmd.options || {}) },
    allowPositionals: true,
    strict: false,
  });
  return await cmd.handler(values, positionals);
}

export async function run(argv) {
  const raw = argv.slice(2);
  const cmd0 = commands.get(raw[0]);
  const sub0 = cmd0 && cmd0.subcommands ? cmd0.subcommands.get(raw[1]) : null;
  const args = shieldNegativePositionals(raw, valueFlagNames(sub0 || cmd0));

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    printHelp();
    // Drain via the event loop like execute(): process.exit() races libuv's
    // async handle teardown on Windows (see exit() above). Entry awaits
    // run(), so returning here exits naturally with flushed stdio.
    process.exitCode = 0;
    return;
  }

  const cmdName = args[0];
  const cmd = commands.get(cmdName);

  if (!cmd) {
    console.error(`Unknown command: ${cmdName}`);
    console.error('Run "tv --help" for a list of commands.');
    process.exitCode = 1;
    return;
  }

  // Handle subcommands (e.g., tv pine get)
  let handler, options;
  if (cmd.subcommands) {
    const subName = args[1];
    if (!subName || subName === '--help' || subName === '-h') {
      printCommandHelp(cmdName, cmd);
      process.exitCode = 0;
      return;
    }
    const sub = cmd.subcommands.get(subName);
    if (!sub) {
      console.error(`Unknown subcommand: ${cmdName} ${subName}`);
      printCommandHelp(cmdName, cmd);
      process.exitCode = 1;
      return;
    }
    handler = sub.handler;
    options = sub.options || {};
    // Parse remaining args after command + subcommand
    try {
      const { values, positionals } = parseArgs({
        args: args.slice(2),
        options: { help: { type: 'boolean', short: 'h' }, ...options },
        allowPositionals: true,
        strict: false,
      });
      if (values.help) {
        console.log(`Usage: tv ${cmdName} ${subName} [options]\n`);
        console.log(sub.description);
        if (Object.keys(options).length > 0) {
          console.log('\nOptions:');
          for (const [k, v] of Object.entries(options)) {
            const flag = v.short ? `-${v.short}, --${k}` : `    --${k}`;
            console.log(`  ${flag.padEnd(20)}${v.description || ''}`);
          }
        }
        process.exitCode = 0;
        return;
      }
      await execute(handler, values, positionals);
    } catch (err) {
      await handleError(err);
    }
  } else {
    handler = cmd.handler;
    options = cmd.options || {};
    try {
      const { values, positionals } = parseArgs({
        args: args.slice(1),
        options: { help: { type: 'boolean', short: 'h' }, ...options },
        allowPositionals: true,
        strict: false,
      });
      if (values.help) {
        printCommandHelp(cmdName, cmd);
        process.exitCode = 0;
        return;
      }
      await execute(handler, values, positionals);
    } catch (err) {
      await handleError(err);
    }
  }
}

async function execute(handler, values, positionals) {
  try {
    const result = await handler(values, positionals);
    console.log(JSON.stringify(result, null, 2));
    // Close CDP before letting the event loop drain. Without this the CDP
    // WebSocket stays open after the result prints and the process never
    // exits — every one-shot `tv <command>` had to be killed by an external
    // timeout. disconnect() is a no-op when no client is connected (e.g.
    // `pine check`, `pine analyze`, help paths), so it costs nothing there.
    // Still no process.exit(): the graceful drain avoids the Windows libuv
    // double-close assertion when undici's fetch keepalive socket is still
    // open at exit time (see exit() above).
    // Bound the cleanup so a slow/silent endpoint can never hold the
    // process open again after the result is printed — the bug we are
    // fixing. 500ms covers the disable() calls + socket close on a healthy
    // link; a stalled endpoint is abandoned and the loop drains.
    // Clear the bound timer as soon as the race settles: the setTimeout is
    // ref'd (deliberately — an unref'd timer cannot by itself hold a loop
    // open, per exit() above), so leaving it pending after a fast
    // disconnect() would keep the process alive for the full 500ms on every
    // clean command, even ones that never opened CDP.
    let disconnectBound;
    try {
      await Promise.race([
        disconnect(),
        new Promise(r => { disconnectBound = setTimeout(r, 500); }),
      ]);
    } catch { /* best effort */ } finally {
      clearTimeout(disconnectBound);
    }
    process.exitCode = 0;
  } catch (err) {
    await handleError(err);
  }
}

async function handleError(err) {
  const message = err.message || String(err);
  // Connection failures get exit code 2
  if (/CDP|connection|ECONNREFUSED|not running/i.test(message)) {
    console.error(JSON.stringify({ success: false, error: message }, null, 2));
    await exit(2);
    return;
  }
  console.error(JSON.stringify({ success: false, error: message }, null, 2));
  await exit(1);
}
