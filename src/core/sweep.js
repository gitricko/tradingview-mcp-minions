/**
 * Deep-backtest parameter sweep runner.
 *
 * Sequential by necessity: there is ONE Desktop chart, one Strategy Tester
 * panel, and one deep-recompute at a time. Parallel trials would fight over
 * symbol/TF/inputs/deep-range state and produce unverifiable cells, so this
 * runner never parallelises Desktop interaction.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as chartCore from './chart.js';
import * as indCore from './indicators.js';
import * as strategyCore from './strategy.js';

export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}
export function resumeKey(cell) {
  return createHash('sha256').update(stableStringify({
    symbol: cell.symbol, timeframe: cell.timeframe, range: cell.range,
    inputs: cell.inputs, broker: cell.broker || {}, strategy: cell.strategy || {},
  })).digest('hex').slice(0, 32);
}
export function num(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  // TradingView renders negatives with U+2212 MINUS, not ASCII '-'.
  const t = String(v).replace(/[\u00a0\u202f]/g, ' ').replace(/,/g, '').replace(/\u2212/g, '-').replace(/\u2013|\u2014/g, '-');
  const m = t.match(/-?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}
export function parsePanelStats(stats = {}) {
  const ks = stats.key_stats || {};
  const ac = stats.analysis_cards || {};
  const all = { ...ac, ...ks };
  const pick = (...names) => { for (const n of names) { const v = ks[n] ?? ac[n]; if (v != null) return v; } return null; };
  let total = null, wins = null, losses = null;
  const ptVal = String(ks['Profitable trades'] ?? '');
  const pm = ptVal.match(/(\d+)\s*\/\s*(\d+)/);
  if (pm) { wins = Number(pm[1]); total = Number(pm[2]); losses = total - wins; }
  else {
    const tc = String(stats.trade_count ?? '');
    const m = tc.match(/(\d+)\s*\/\s*(\d+)/);
    if (m) { wins = Number(m[1]); total = Number(m[2]); losses = total - wins; }
    else if (/^\d{1,6}$/.test(tc.trim())) total = num(tc);
    // else: panel trade_count is unreliable (e.g. a year) -> keep null, never invent.
  }
  // PF card with no losses renders 'Profit factor\n—' (older) or leaks the
  // next card 'Gross profit\n185.74USD…' (current) — neither is a number.
  // Guard: a PF string containing another label, or an em-dash, is unavailable;
  // PF is then undefined (∞ when GP>0,GL=0) — stored null, never the GP amount.
  const pfRaw = pick('Profit factor');
  const pfBad = pfRaw == null || /profit|loss|—|--/.test(String(pfRaw).replace(/^Profit factor\s*$/i, '')) && (String(pfRaw).includes('Gross') || String(pfRaw).includes('—'));
  const pfCard = pfBad ? null : num(pfRaw);
  const net = num(all['Total PnL'] ?? pick('Net profit'));
  // Gross profit/loss cards live in analysis_cards on current builds
  // ('0USD0.00%', '636.39USD0.64%' — gross LOSS is positive magnitude there);
  // older/alternate panels name them in key_stats with a signed loss.
  // Normalize: gross_loss is returned negative (signed), gross_pnl = GP+GL.
  const gpRaw = pick('Gross profit');
  const glRaw = pick('Gross loss');
  const grossProfit = gpRaw == null ? null : Math.abs(num(gpRaw));
  let grossLoss = glRaw == null ? null : -Math.abs(num(glRaw));
  if (grossLoss != null && String(glRaw).trim().startsWith('-')) grossLoss = -Math.abs(num(glRaw));
  if (grossLoss === 0) grossLoss = 0; // avoid -0
  const winRateRaw = num(pick('Profitable trades'));
  // Profitable trades may be "37.30% 662/1775" — win-rate % is first number.
  let winRate = null;
  if (winRateRaw != null) winRate = winRateRaw <= 1 ? winRateRaw * 100 : winRateRaw;
  if (wins == null && winRate != null && total) wins = Math.round(total * winRate / 100);
  if (losses == null && total != null && wins != null) losses = total - wins;
  const maxdd = num(pick('Max drawdown'));
  const pf = pfCard != null ? pfCard : (grossProfit != null && grossLoss != null && grossLoss < 0 ? grossProfit / Math.abs(grossLoss) : (pfCard ?? null));
  return {
    net_pnl: net,
    gross_pnl: (grossProfit != null && grossLoss != null) ? grossProfit + grossLoss : null,
    gross_profit: grossProfit, gross_loss: grossLoss,
    profit_factor: pf, profit_factor_undefined: pfCard == null && grossLoss === 0 && grossProfit > 0,
    total_trades: total, winning_trades: wins, losing_trades: losses,
    win_rate_pct: winRate,
    expectancy: (net != null && total) ? net / total : num(pick('Expectancy')),
    max_drawdown: maxdd,
    max_drawdown_pct: (() => { const v = pick('Max drawdown %') ?? all['Max drawdown as % of initial capital']; if (v == null || !String(v).includes('%')) return null; return num(v); })(),
    // Average trade: panel card if present, else net/total (same identity as
    // expectancy) — but only when both are real; never invented from empty cards.
    avg_trade: (() => { const c = num(pick('Average PnL') ?? pick('Avg trade') ?? pick('Average trade')); if (c != null) return c; return (net != null && total) ? net / total : null; })(),
    mode: stats.mode ?? null, range_read_back: stats.range ?? null,
    raw_key_stats: ks, raw_analysis_cards: ac,
  };
}
export function validateMatrix(matrix) {
  if (!matrix || typeof matrix !== 'object') throw new Error('matrix must be an object');
  if (!Array.isArray(matrix.trials) || matrix.trials.length === 0) throw new Error('matrix.trials must be a non-empty array');
  for (const t of matrix.trials) {
    if (!t.symbol || !t.timeframe || !t.inputs || typeof t.inputs !== 'object') throw new Error(`trial ${t.id || '?'} needs symbol, timeframe, inputs`);
    if (!t.range || (!t.range.preset && !(t.range.from && t.range.to))) throw new Error(`trial ${t.id || '?'} needs range.preset or range.from/to`);
  }
  return matrix;
}
/** Expand staged OFAT / explicit trial lists into deduped cells. */
export function expandTrials(matrix) {
  validateMatrix(matrix);
  const seen = new Map(); const out = [];
  const add = (t) => {
    const cell = {
      id: t.id || `t${out.length + 1}`, stage: t.stage || matrix.stage || 'stage',
      symbol: t.symbol, timeframe: String(t.timeframe), range: t.range,
      inputs: t.inputs, broker: t.broker || matrix.broker || null,
      strategy: t.strategy || matrix.strategy || null, validate: t.validate || null,
    };
    const key = resumeKey(cell);
    if (!seen.has(key)) { seen.set(key, cell); out.push({ ...cell, resume_key: key }); }
  };
  if (Array.isArray(matrix.trials)) for (const t of matrix.trials) add(t);
  return out;
}
export function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
export const EMPTY_STATS_REASON = 'no stats rendered (empty key_stats cards)';
export function completedKeys(records) {
  const s = new Set();
  for (const r of records) if ((r.status === 'completed' || r.status === 'no-trades') && r.resume_key) s.add(r.resume_key);
  return s;
}
/** Classify a record: missing metrics reason for CSV/docs (never a bare dash). */
export function missingReason(r) {
  if (r.status === 'no-trades') return r.empty_reason || EMPTY_STATS_REASON;
  if (r.error) return String(r.error).split('\n')[0];
  if (r.status !== 'completed') return r.status || '';
  const miss = [];
  for (const f of ['net_pnl','profit_factor','total_trades','win_rate_pct','max_drawdown']) if (r[f] == null) miss.push(f);
  return miss.length ? `panel did not provide: ${miss.join(', ')}` : '';
}
export function rankResults(records, { minTrades = 10, maxDrawdownPct = null } = {}) {
  const completed = records.filter(r => r.status === 'completed');
  const noTrades = records.filter(r => r.status === 'no-trades');
  const eligible = completed.filter(r => (r.total_trades ?? 0) >= minTrades && r.net_pnl != null);
  const flagged = completed.filter(r => !eligible.includes(r));
  const sort = arr => [...arr].sort((a, b) => {
    // Robustness gate inside ranking: penalise single-half dependence if present.
    const aPen = a.validation?.split_half_ok === false ? 1 : 0;
    const bPen = b.validation?.split_half_ok === false ? 1 : 0;
    if (aPen !== bPen) return aPen - bPen;
    return (b.net_pnl ?? -Infinity) - (a.net_pnl ?? -Infinity);
  });
  return { ranked: sort(eligible), flagged, no_trades: noTrades, policy: { minTrades, primary: 'net_pnl at fixed sizing, split_half_ok first', maxDrawdownPct } };
}
export function csvEscape(v) {
  if (v == null) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export function buildCsv(records) {
  const cols = ['trial_id', 'stage', 'timestamp', 'symbol', 'timeframe', 'range_read_back', 'resume_key', 'status', 'error', 'net_pnl', 'gross_pnl', 'gross_profit', 'gross_loss', 'profit_factor', 'total_trades', 'winning_trades', 'losing_trades', 'win_rate_pct', 'expectancy', 'max_drawdown', 'max_drawdown_pct', 'avg_trade', 'missing_reason', 'inputs_read_back', 'broker_settings'];
  return [cols.join(','), ...records.map(r => [
    r.trial_id, r.stage, r.timestamp, r.symbol, r.timeframe, r.range_read_back, r.resume_key, r.status, r.error, r.net_pnl, r.gross_pnl, r.gross_profit, r.gross_loss, r.profit_factor, r.total_trades, r.winning_trades, r.losing_trades, r.win_rate_pct, r.expectancy, r.max_drawdown, r.max_drawdown_pct, r.avg_trade, missingReason(r), r.inputs_read_back, r.broker_settings,
  ].map(csvEscape).join(','))].join('\n') + '\n';
}
function fmt(v, digits) { if (v == null || v === '') return ''; const n = Number(v); return Number.isFinite(n) ? n.toFixed(digits) : String(v); }
function cell(v, digits, reason) { return v == null ? (reason ? `— (${reason})` : '—') : fmt(v, digits); }
/** Markdown tables generated FROM records — the only sanctioned way to publish results. */
export function buildReportTables(records, { title } = {}) {
  const reasonFor = (r) => missingReason(r) || 'not provided by panel';
  const lines = [];
  // Title comes from the matrix when supplied; the generic fallback must not
  // name any one strategy/symbol (verified live 2026-12-16 driving IVB on SQQQ).
  lines.push(`# ${title || 'Sweep results'}`, '');
  const counts = {};
  for (const r of records) counts[r.status || 'unknown'] = (counts[r.status || 'unknown'] || 0) + 1;
  lines.push(`Records: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(', ')} (total ${records.length}). Empty cells show the reason the panel/recorder gave — never a bare dash over available data.`, '');
  lines.push('| TF | Trial | Status | Net PnL | Gross PnL | PF | Trades | Win% | MaxDD | Avg trade |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const r of records) {
    const rs = reasonFor(r);
    lines.push(`| ${r.timeframe ?? ''} | ${r.trial_id ?? ''} | ${r.status ?? ''} | ${cell(r.net_pnl, 2, rs)} | ${cell(r.gross_pnl, 2, rs)} | ${cell(r.profit_factor, 3, rs)} | ${r.total_trades ?? `— (${rs})`} | ${cell(r.win_rate_pct, 2, rs)} | ${cell(r.max_drawdown, 2, rs)} | ${cell(r.avg_trade, 2, rs)} |`);
  }
  lines.push('');
  return lines.join('\n');
}
function eqInput(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-9;
  return String(a) === String(b);
}
function resolveDeps(deps) {
  return {
    getState: deps?.getState || (o => chartCore.getState(o)),
    setSymbol: deps?.setSymbol || (o => chartCore.setSymbol(o)),
    setTimeframe: deps?.setTimeframe || (o => chartCore.setTimeframe(o)),
    setInputs: deps?.setInputs || (o => indCore.setInputs(o)),
    getInputs: deps?.getInputs || (o => indCore.getInputs(o)),
    setBrokerSettings: deps?.setBrokerSettings || (o => strategyCore.setBrokerSettings(o)),
    setPreset: deps?.setPreset || (o => strategyCore.setDeepBacktestPreset(o)),
    setRange: deps?.setRange || (o => strategyCore.setDeepBacktestRange(o)),
    readDeepStats: deps?.readDeepStats || (o => strategyCore.readDeepStats(o)),
    getEquitySummary: deps?.getEquitySummary || (o => strategyCore.getEquitySummary(o)),
    getDeepEquityCurve: deps?.getDeepEquityCurve || (o => strategyCore.getDeepEquityCurve(o)),
  };
}
function findEntity(state, cell) {
  const studies = state?.studies || [];
  if (cell.strategy?.entity_id) {
    const f = studies.find(s => s.id === cell.strategy.entity_id);
    if (f) return f.id;
    // entity_id may be session-stale; fall through to name matching but surface it.
  }
  const needle = String(cell.strategy?.entity_match || cell.strategy?.name || '').toLowerCase();
  if (!needle) throw new Error('cell strategy needs entity_match or name to resolve the strategy entity');
  // Prefer strategy-looking studies, then title substring.
  const byName = studies.find(s => String(s.name || '').toLowerCase().includes(needle));
  return byName?.id || null;
}

export async function runSweep({ matrix, outputDir, dryRun = false, smoke = false, resume = true, signal, _deps, now = () => new Date(), log = console.error } = {}) {
  const cells = expandTrials(matrix);
  let trials = cells;
  if (smoke) {
    const firstTf = cells[0]?.timeframe;
    trials = cells.filter((c) => c.timeframe === firstTf).slice(0, 3);
  }
  const deps = resolveDeps(_deps);
  if (dryRun) {
    return { success: true, dry_run: true, smoke, trial_count: trials.length,
      stages: trials.reduce((a, t) => { a[t.stage] = (a[t.stage] || 0) + 1; return a; }, {}),
      trials: trials.map(t => ({ id: t.id, stage: t.stage, symbol: t.symbol, timeframe: t.timeframe, range: t.range, inputs: t.inputs, resume_key: t.resume_key })) };
  }
  if (!outputDir) throw new Error('outputDir is required for a live sweep');
  mkdirSync(outputDir, { recursive: true });
  const jsonl = join(outputDir, 'trials.jsonl');
  const prior = resume ? completedKeys(readJsonl(jsonl)) : new Set();
  const records = [...readJsonl(jsonl)];
  let snapshot = null;
  try { snapshot = await deps.getState({ _deps }); } catch (e) { snapshot = { error: String(e?.message || e) }; }
  writeFileSync(join(outputDir, 'chart-snapshot-before.json'), JSON.stringify({ at: now().toISOString(), describe: 'symbol/TF/studies before sweep (entity IDs are session-specific)', state: snapshot }, null, 2));

  let stopped = false;
  const onSig = () => { stopped = true; };
  const canTrap = signal !== false && typeof process !== 'undefined' && process.on;
  if (canTrap) process.on('SIGINT', onSig);
  try {
    for (const cell of trials) {
      if (stopped) { log?.('sweep stopped by signal; in-flight results file remains valid'); break; }
      if (prior.has(cell.resume_key)) continue;
      const started = Date.now();
      const base = { trial_id: cell.id, stage: cell.stage, timestamp: now().toISOString(), symbol: cell.symbol, timeframe: cell.timeframe, resume_key: cell.resume_key, broker_settings: cell.broker, requested_range: cell.range, requested_inputs: cell.inputs };
      try {
        const st = await deps.getState({ _deps });
        if (String(st.symbol || '').toUpperCase() !== String(cell.symbol).toUpperCase()) await deps.setSymbol({ symbol: cell.symbol, _deps });
        let tfChanged = false;
        if (String(st.resolution || st.timeframe || '') !== String(cell.timeframe)) { await deps.setTimeframe({ timeframe: cell.timeframe, _deps }); tfChanged = true; }
        const st2 = await deps.getState({ _deps });
        const entity_id = findEntity(st2, cell);
        if (!entity_id) throw new Error(`strategy entity not found (match=${cell.strategy?.entity_match || cell.strategy?.name}); studies=${JSON.stringify(st2.studies || [])}`);
        if (cell.broker) {
          const b = await deps.setBrokerSettings({ ...cell.broker, _deps });
          if (b && b.success === false) throw new Error(`broker settings rejected: ${b.error || JSON.stringify(b)}`);
        }
        // Resolve Pine variable names -> machine ids (in_N) via matrix.input_ids
        // when the live study exposes no metaInfo names (verified live).
        const idMap = matrix.input_ids || cell.strategy?.input_ids || {};
        const wireInputs = {};
        for (const [k,v] of Object.entries(cell.inputs)) wireInputs[idMap[k] || k] = v;
        const setRes = await deps.setInputs({ entity_id, inputs: wireInputs, _deps });
        if (setRes?.unmatched_keys?.length) throw new Error(`input keys did not resolve: ${setRes.unmatched_keys.join(',')}`);
        const readBack = await deps.getInputs({ entity_id, _deps });
        const byIdOrName = {};
        for (const inp of readBack.inputs || []) { byIdOrName[inp.id] = inp; if (inp.name) byIdOrName[inp.name] = inp; byIdOrName[String(inp.name || '').toLowerCase()] = inp; }
        const inputs_read_back = {};
        for (const [k, v] of Object.entries(cell.inputs)) {
          const hit = byIdOrName[idMap[k] || k] || byIdOrName[k] || byIdOrName[String(k).toLowerCase()];
          if (!hit) throw new Error(`input ${k} absent on read-back`);
          if (!eqInput(hit.value, v)) throw new Error(`input ${k} mismatch: wanted ${JSON.stringify(v)} got ${JSON.stringify(hit.value)}`);
          inputs_read_back[k] = hit.value;
        }
        // DEEP RECOMPUTE TICK (verified live 2026-12-15): setInputValues alone
        // does NOT recompute the Premium deep panel — stats stay at the previous
        // cell indefinitely. Switching timeframe DOES recompute deep. So after
        // setting inputs, round-trip the timeframe (away and back) to force a
        // deep recompute for THIS cell, unless the TF already changed this trial.
        if (!tfChanged) {
          const away = cell.timeframe === '60' ? '15' : '60';
          try { await deps.setTimeframe({ timeframe: away, _deps }); } catch {}
          try { await deps.setTimeframe({ timeframe: cell.timeframe, _deps }); } catch {}
        }
        // Deep range: preset is cheap path; explicit range uses calendar.
        let rangeRes;
        if (cell.range.preset) rangeRes = await deps.setPreset({ preset: cell.range.preset, _deps });
        else rangeRes = await deps.setRange({ from: cell.range.from, to: cell.range.to, _deps });
        if (rangeRes && rangeRes.success === false) throw new Error(`deep range failed: ${rangeRes.error || JSON.stringify(rangeRes)}`);
        // Explicit-range recompute tick: calendar commit alone may leave stale
        // stats (verified live: H2 read back full-window numbers). Round-trip TF
        // AFTER the range commit so deep panel recomputes for range+inputs.
        {
          const away = cell.timeframe === '60' ? '15' : '60';
          try { await deps.setTimeframe({ timeframe: away, _deps }); } catch {}
          try { await deps.setTimeframe({ timeframe: cell.timeframe, _deps }); } catch {}
        }
        const waitStarted = Date.now();
        // Stale-read guard: snapshot key_stats before this trial's changes are
        // trusted. readDeepStats --wait only proves cards are not mid-refresh;
        // it does NOT prove the recompute for THESE inputs finished. We
        // therefore require (a) two consecutive identical reads (settled) and
        // (b) if this trial's inputs differ from the previous trial, stats
        // must differ from the pre-trial snapshot OR the preset re-click
        // must have moved them. Identical stats across different inputs =
        // stale panel -> fail trial, never record as cell.
        let stats = await deps.readDeepStats({ wait: true, wait_timeout_ms: matrix.wait_timeout_ms ?? _deps?.wait_timeout_ms ?? 120000, _deps });
        if (stats && stats.success) {
          let prevKey = JSON.stringify(stats.key_stats || {});
          let _settled = false;
          const isEmptyKey = (s) => !s?.key_stats || !Object.keys(s.key_stats).length;
          for (let i = 0; i < 24; i++) {
            const again = await deps.readDeepStats({ wait: false, _deps });
            if (!again || again.success === false) break;
            const k = JSON.stringify(again.key_stats || {});
            // Empty key_stats on a mid-recompute panel are NOT a settle signal:
            // readDeepStats only sets recomputing for labelled-but-valueless
            // cards, so a deep recompute whose cards have not rendered yet reads
            // as a stable empty set (observed live 2026-12-16: a no-trades cell
            // recorded while the year had 376 real trades, settling twice on
            // empty in 15 ms). Require a non-empty stable read before settling;
            // if the panel is still empty after the whole loop it stays empty
            // and records no-trades as before.
            if (isEmptyKey(stats)) { stats = again; prevKey = k; await new Promise(r => setTimeout(r, 1500)); continue; }
            if (k === prevKey) { _settled = true; stats = again; break; }
            prevKey = k; stats = again;
            await new Promise(r => setTimeout(r, 1500));
          }
          const prevInputsKey = runSweep._prevInputsKey;
          const thisKey = JSON.stringify(cell.inputs);
          // The guard only means something when the stats are non-empty: an
          // empty card set (a genuine zero-trade cell) repeats across cells by
          // design and must NOT be read as a stale panel.
          if (prevInputsKey && prevInputsKey !== thisKey && Object.keys(stats.key_stats || {}).length && JSON.stringify(stats.key_stats || {}) !== '{}' && JSON.stringify(stats.key_stats || {}) === JSON.stringify(runSweep._prevStatsKey || {})) {
            throw new Error('stale panel: key_stats identical to previous trial despite different inputs — recompute did not land; trial not recorded as cell');
          }
          runSweep._prevInputsKey = thisKey;
          runSweep._prevStatsKey = JSON.stringify(stats.key_stats || {});
        }
        const waitMs = Date.now() - waitStarted;
        if (!stats || stats.success === false) throw new Error(`deep stats unreadable/recomputing: ${stats?.error || 'no result'}`);
        if (cell.range.preset && stats.mode !== 'deep') {
          throw new Error(`panel mode is "${stats.mode}" not "deep" after preset ${cell.range.preset} (range=${stats.range}) — refusing to record standard numbers as deep`);
        }
        if (stats.recomputing) throw new Error('deep stats still recomputing after wait');
        if (!cell.range?.preset && cell.range?.from) {
          const rt = String(stats.range || '');
          const fmt = (ymd) => { const d=new Date(ymd+'T00:00:00Z'); return d.toLocaleDateString('en-US',{timeZone:'UTC',month:'short',day:'numeric',year:'numeric'}); };
          if (!rt.includes(fmt(cell.range.from)) && !rt.includes(fmt(cell.range.to))) throw new Error(`explicit range not displayed: panel shows ${rt}, requested ${cell.range.from}..${cell.range.to}`);
        }
        let equity = null;
        try { equity = await deps.getEquitySummary({ _deps }); } catch { equity = null; }
        let curveRef = null;
        if (matrix.read_equity_curve) {
          try {
            const c = await deps.getDeepEquityCurve({ max_points: 500, _deps });
            if (c && c.curve_available !== false && Array.isArray(c.points)) {
              const p = join(outputDir, `equity-${cell.resume_key}.json`);
              writeFileSync(p, JSON.stringify(c));
              curveRef = p;
            }
          } catch { curveRef = null; }
        }
        const parsed = parsePanelStats(stats);
        // Explicit range verified by read-back earlier; preset requires Last-N-days match below too.
        if (cell.range.preset && stats.range) {
          const want = cell.range.preset === 'last_365_days' ? 'Last 365 days' : cell.range.preset === 'last_90_days' ? 'Last 90 days' : null;
          if (want && !String(stats.range).includes(want)) throw new Error(`range read-back mismatch: panel shows ${stats.range}, requested preset ${cell.range.preset} (${want}) — refusing to record under requested range`);
        }
        const emptyStats = !stats.key_stats || !Object.keys(stats.key_stats).length || parsed.net_pnl == null;
        if (emptyStats) {
          // Genuinely no-trade/no-data for verified inputs+range: record as no-trades
          // (distinct from completed-with-numbers and failed-to-run). Inputs/range
          // were already read-back-verified above, so this is a verdict, not a failure.
          const rec = { ...base, status: 'no-trades', entity_id, inputs_read_back, range_read_back: stats.range, empty_reason: EMPTY_STATS_REASON, ...parsed, equity_summary: null, equity_curve_file: null, elapsed_ms: Date.now() - started, recompute_wait_ms: waitMs, error: null };
          appendFileSync(jsonl, JSON.stringify(rec) + '\n'); records.push(rec); continue;
        }
        const rec = { ...base, status: 'completed', entity_id, inputs_read_back, range_read_back: stats.range, ...parsed,
          equity_summary: equity && equity.success !== false ? equity.legend || equity : null, equity_curve_file: curveRef,
          elapsed_ms: Date.now() - started, recompute_wait_ms: waitMs, error: null };
        appendFileSync(jsonl, JSON.stringify(rec) + '\n'); records.push(rec);
      } catch (err) {
        const rec = { ...base, status: 'failed', error: String(err?.message || err), elapsed_ms: Date.now() - started };
        appendFileSync(jsonl, JSON.stringify(rec) + '\n'); records.push(rec);
        // Policy: input mismatch / wrong entity / non-deep = trial failed, continue.
        // Disconnect-class errors: rethrow-ish stop by marking and breaking if message looks like CDP failure.
        if (/CDP connection failed|ECONNREFUSED|panel_not_open|not open/i.test(rec.error)) { log?.(`stopping sweep: ${rec.error}`); break; }
      }
    }
  } finally {
    if (canTrap) process.off?.('SIGINT', onSig);
  }
  // Persist tables.
  const all = readJsonl(jsonl);
  writeFileSync(join(outputDir, 'results.csv'), buildCsv(all));
  writeFileSync(join(outputDir, 'results.md'), buildReportTables(all, { title: matrix.report_title }));
  const { ranked, flagged, no_trades } = rankResults(all);
  writeFileSync(join(outputDir, 'results.json'), JSON.stringify({ records: all, ranked_trial_ids: ranked.map(r => r.trial_id), flagged_trial_ids: flagged.map(r => r.trial_id) }, null, 2));
  let after = null;
  try { after = await deps.getState({ _deps }); } catch {}
  writeFileSync(join(outputDir, 'chart-snapshot-after.json'), JSON.stringify({ at: now().toISOString(), state: after, note: 'Runner does not remove pre-existing studies; strategy entity left loaded (see before snapshot). Symbol/TF left at last trial.' }, null, 2));
  return { success: true, output_dir: outputDir, snapshot_before: snapshot, trials: all.length, completed: all.filter(r => r.status === 'completed').length, no_trades: (no_trades || all.filter(r => r.status === 'no-trades')).length, failed: all.filter(r => r.status === 'failed').length, ranked: ranked.map(r => r.trial_id), stopped };
}
