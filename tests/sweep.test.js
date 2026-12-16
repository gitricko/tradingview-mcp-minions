import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expandTrials, parsePanelStats, rankResults, resumeKey, runSweep, buildCsv, buildReportTables, missingReason } from '../src/core/sweep.js';
import { getInputs } from '../src/core/indicators.js';

const baseInputs = { sigDirection: 'Same Direction', rr: 2.0, emaLen: 200 };
function matrix(n = 2) {
  const trials = [];
  for (let i = 0; i < n; i++) trials.push({ id: `t${i}`, stage: 'stage0', symbol: 'MES1!', timeframe: '60', range: { preset: 'last_365_days' }, inputs: { ...baseInputs, rr: 2 + i } });
  return { broker: { initial_capital: '100000' }, strategy: { entity_match: 'SwpManip' }, trials };
}
function fakeDeps({ mismatch = false, mode = 'deep' } = {}) {
  const inputs = { sigDirection: 'Same Direction', rr: 2, emaLen: 200 };
  return {
    getState: async () => ({ success: true, symbol: 'MES1!', resolution: '60', studies: [{ id: 'ent1', name: 'SwpManipSt' }] }),
    setSymbol: async () => ({ success: true }),
    setTimeframe: async () => ({ success: true, timeframe: '60' }),
    setBrokerSettings: async () => ({ success: true }),
    setInputs: async ({ inputs: inp }) => {
      Object.assign(inputs, inp);
      return { success: true, updated_inputs: inp, unmatched_keys: [], detected_inputs: [] };
    },
    getInputs: async () => ({ success: true, entity_id: 'ent1', inputs: [
      { id: 'in_0', name: 'sigDirection', value: inputs.sigDirection },
      { id: 'in_1', name: 'emaLen', value: inputs.emaLen },
      { id: 'in_2', name: 'rr', value: mismatch ? 9.9 : inputs.rr },
    ] }),
    setPreset: async () => ({ success: true, preset: 'last_365_days', display_range: 'Last 365 days' }),
    setRange: async () => ({ success: true }),
    readDeepStats: async () => ({ success: true, mode, range: 'Last 365 days', trade_count: '30', recomputing: false,
      key_stats: { 'Total PnL': '1,234.50 USD', 'Profit factor': '1.42', 'Max drawdown': '500.00 USD', 'Profitable trades': '40.00% 12/30' },
      analysis_cards: { 'Gross profit': '2000', 'Gross loss': '-765.50' } }),
    getEquitySummary: async () => ({ success: true, legend: { cumulative_pnl: '1,234.50' } }),
    getDeepEquityCurve: async () => ({ curve_available: false }),
  };
}

describe('sweep matrix expansion + resume key', () => {
  it('dedups identical cells and keys by symbol+TF+range+inputs+broker', () => {
    const m = matrix(1); m.trials.push({ ...m.trials[0], id: 'dup' });
    const cells = expandTrials(m);
    assert.equal(cells.length, 1);
    assert.equal(resumeKey(cells[0]), resumeKey(cells[0]));
    assert.notEqual(resumeKey({ ...cells[0], timeframe: '15' }), cells[0].resume_key);
  });
  it('rejects matrix without range', () => {
    assert.throws(() => expandTrials({ trials: [{ symbol: 'X', timeframe: '60', inputs: {} }] }), /range/);
  });
});

describe('parsePanelStats', () => {
  it('parses counts and distinguishes nulls', () => {
    const p = parsePanelStats({ mode: 'deep', range: 'Last 365 days', trade_count: '12/30', key_stats: { 'Total PnL': '-100 USD', 'Profit factor': '0.9', 'Profitable trades': '40% 12/30' } });
    assert.equal(p.total_trades, 30); assert.equal(p.winning_trades, 12); assert.equal(p.losing_trades, 18);
    assert.equal(p.net_pnl, -100); assert.equal(p.expectancy, -100 / 30);
    const empty = parsePanelStats({ key_stats: {} });
    assert.equal(empty.net_pnl, null); assert.equal(empty.total_trades, null);
  });
  it('parses U+2212, concatenated MaxDD, and profitable-trades strings', () => {
    const p = parsePanelStats({ key_stats: { 'Total PnL': '\u22121,011.01USD\n\u22121.01%', 'Max drawdown': '1,309.79USD1.31%', 'Profitable trades': '30.77%\n4/13', 'Profit factor': '0.629' } });
    assert.equal(p.net_pnl, -1011.01); assert.equal(p.max_drawdown, 1309.79);
    assert.equal(p.win_rate_pct, 30.77); assert.equal(p.total_trades, 13); assert.equal(p.winning_trades, 4);
    assert.equal(p.avg_trade, -1011.01 / 13); // derived, = expectancy, not invented 0
  });
  it('extracts gross profit/loss from analysis_cards concatenated USD strings', () => {
    const p = parsePanelStats({ key_stats: { 'Total PnL': '\u2212636.39USD\n\u22120.64%', 'Profitable trades': '0.00%\n0/1', 'Profit factor': '0' }, analysis_cards: { 'Gross profit': '0USD0.00%', 'Gross loss': '636.39USD0.64%' } });
    assert.equal(p.gross_profit, 0); assert.equal(p.gross_loss, -636.39); assert.equal(p.gross_pnl, -636.39);
    assert.equal(p.avg_trade, -636.39);
  });
  it('PF card leaking next card / em-dash is unavailable, never GP amount', () => {
    for (const pf of ['Gross profit\n185.74USD0.19%', 'Profit factor\n\u2014']) {
      const p = parsePanelStats({ key_stats: { 'Total PnL': '+185.74USD', 'Profit factor': pf, 'Profitable trades': '100%\n1/1' }, analysis_cards: { 'Gross profit': '185.74USD0.19%', 'Gross loss': '0USD0.00%' } });
      assert.equal(p.profit_factor, null); assert.equal(p.profit_factor_undefined, true); assert.equal(p.gross_pnl, 185.74);
    }
  });
  it('empty-cards shape yields nulls (unavailable, not 0)', () => {
    const p = parsePanelStats({ key_stats: {}, analysis_cards: {} });
    assert.equal(p.net_pnl, null); assert.equal(p.gross_pnl, null); assert.equal(p.avg_trade, null); assert.equal(p.win_rate_pct, null);
  });
  it('avg_trade card wins over derived', () => {
    const p = parsePanelStats({ key_stats: { 'Total PnL': '100 USD', 'Profitable trades': '50% 1/2' }, analysis_cards: { 'Average PnL': '42' } });
    assert.equal(p.avg_trade, 42);
  });
});

describe('runSweep with fakes', () => {
  it('completes a trial, persists JSONL + CSV, and resumes (skips completed)', async () => {
    const out = mkdtempSync(join(tmpdir(), 'sweep-'));
    const r1 = await runSweep({ matrix: matrix(1), outputDir: out, _deps: fakeDeps(), signal: false });
    assert.equal(r1.completed, 1);
    assert.ok(existsSync(join(out, 'trials.jsonl')));
    assert.match(readFileSync(join(out, 'results.csv'), 'utf8'), /MES1!/);
    const r2 = await runSweep({ matrix: matrix(1), outputDir: out, _deps: fakeDeps(), signal: false });
    // resume: no duplicate append
    const lines = readFileSync(join(out, 'trials.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    assert.equal(r2.completed, 1);
  });
  it('input mismatch fails trial, never records verified cell', async () => {
    const out = mkdtempSync(join(tmpdir(), 'sweep-'));
    const r = await runSweep({ matrix: matrix(1), outputDir: out, _deps: fakeDeps({ mismatch: true }), signal: false });
    assert.equal(r.failed, 1); assert.equal(r.completed, 0);
    const rec = JSON.parse(readFileSync(join(out, 'trials.jsonl'), 'utf8').trim());
    assert.equal(rec.status, 'failed'); assert.match(rec.error, /mismatch/);
  });
  it('standard mode after preset fails trial (no silent standard-as-deep)', async () => {
    const out = mkdtempSync(join(tmpdir(), 'sweep-'));
    const r = await runSweep({ matrix: matrix(1), outputDir: out, _deps: fakeDeps({ mode: 'standard' }), signal: false });
    assert.equal(r.failed, 1);
  });
  it('dry-run touches no deps', async () => {
    let touched = false;
    const deps = fakeDeps(); deps.getState = async () => { touched = true; };
    const r = await runSweep({ matrix: matrix(3), dryRun: true, _deps: deps, signal: false });
    assert.equal(r.trial_count, 3); assert.equal(touched, false);
  });
  it('smoke limits to first TF first 3', async () => {
    const r = await runSweep({ matrix: matrix(5), dryRun: true, smoke: true, signal: false });
    assert.equal(r.trial_count, 3);
  });
  // Explicit-range matrix with live-style range display: the runner verifies
  // the displayed range for explicit ranges, so fakes must echo the display form.
  function yearMatrix() {
    return { broker: null, strategy: { entity_match: 'SwpManip' }, trials: [{ id: 't0', stage: 'stage0', symbol: 'MES1!', timeframe: '60', range: { from: '2023-01-01', to: '2023-12-31' }, inputs: { rr: 2 } }] };
  }
  const liveRangeStr = () => {
    const fmt = (ymd) => { const d = new Date(ymd + 'T00:00:00Z'); return d.toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }); };
    return `${fmt('2023-01-01')} \u2014 ${fmt('2023-12-31')}`;
  };
  it('empty key_stats on first reads is not a settle signal (mid-recompute guard)', async () => {
    const out = mkdtempSync(join(tmpdir(), 'sweep-'));
    const deps = fakeDeps();
    // Live failure mode (2026-12-16 IVB yearly smoke): deep recompute still
    // running -> readDeepStats returns success with empty key_stats twice in a
    // row and the OLD settle loop recorded a real 376-trade year as no-trades
    // in 15 ms. Fake: first two reads empty, then real numbers.
    const liveRange = liveRangeStr();
    let n = 0;
    deps.readDeepStats = async () => {
      n++;
      if (n <= 2) return { success: true, mode: 'deep', range: liveRange, trade_count: '2023', recomputing: false, key_stats: {}, analysis_cards: {} };
      return { success: true, mode: 'deep', range: liveRange, trade_count: '376', recomputing: false,
        key_stats: { 'Total PnL': '\u22123,926.63USD', 'Profit factor': '0.818', 'Max drawdown': '6,363.74USD', 'Profitable trades': '53.19% 200/376' }, analysis_cards: {} };
    };
    const r = await runSweep({ matrix: yearMatrix(), outputDir: out, _deps: deps, signal: false });
    assert.equal(r.no_trades, 0, `failed=${r.failed} completed=${r.completed}: ${readFileSync(join(out, 'trials.jsonl'), 'utf8').slice(0, 300)}`);
    assert.equal(r.completed, 1);
    const rec = JSON.parse(readFileSync(join(out, 'trials.jsonl'), 'utf8').trim());
    assert.equal(rec.total_trades, 376);
  });
  it('persistently empty panel still records no-trades (genuine zero-trade cell)', async () => {
    const out = mkdtempSync(join(tmpdir(), 'sweep-'));
    const deps = fakeDeps();
    const liveRange = liveRangeStr();
    deps.readDeepStats = async () => ({ success: true, mode: 'deep', range: liveRange, trade_count: '2026', recomputing: false, key_stats: {}, analysis_cards: {} });
    const r = await runSweep({ matrix: yearMatrix(), outputDir: out, _deps: deps, signal: false });
    assert.equal(r.no_trades, 1, `failed=${r.failed}: ${readFileSync(join(out, 'trials.jsonl'), 'utf8').slice(0, 400)}`); assert.equal(r.completed, 0); assert.equal(r.failed, 0);
  });
});

describe('ranking', () => {
  it('flags tiny-trade cells and ranks by net PnL at fixed sizing', () => {
    const recs = [
      { trial_id: 'a', status: 'completed', net_pnl: 1000, total_trades: 50 },
      { trial_id: 'b', status: 'completed', net_pnl: 99999, total_trades: 2 },
      { trial_id: 'c', status: 'failed', net_pnl: 5 },
    ];
    const { ranked, flagged, no_trades } = rankResults([{ trial_id: 'a', status: 'completed', net_pnl: 1000, total_trades: 50 }, { trial_id: 'b', status: 'completed', net_pnl: 99999, total_trades: 2 }, { trial_id: 'c', status: 'failed', net_pnl: 5 }, { trial_id: 'd', status: 'no-trades', net_pnl: null }]);
    assert.deepEqual(ranked.map(r => r.trial_id), ['a']);
    assert.ok(flagged.some(r => r.trial_id === 'b'));
    assert.deepEqual(no_trades.map(r => r.trial_id), ['d']); // excluded from ranked+flagged
  });
  it('no-trades cell (empty cards) records as no-trades, not completed/failed', async () => {
    const out = mkdtempSync(join(tmpdir(), 'sweep-'));
    const deps = fakeDeps(); const origStats = deps.readDeepStats;
    deps.readDeepStats = async (o) => { const s = await origStats(o); return { ...s, key_stats: {}, analysis_cards: {} }; };
    const r = await runSweep({ matrix: matrix(1), outputDir: out, _deps: deps, signal: false });
    assert.equal(r.no_trades, 1); assert.equal(r.completed, 0); assert.equal(r.failed, 0);
    const rec = JSON.parse(readFileSync(join(out, 'trials.jsonl'), 'utf8').trim());
    assert.equal(rec.status, 'no-trades'); assert.match(missingReason(rec), /no stats rendered/);
    assert.ok(existsSync(join(out, 'results.md')));
    // resume skips no-trades too (verified cell)
    const r2 = await runSweep({ matrix: matrix(1), outputDir: out, _deps: deps, signal: false });
    assert.equal(readFileSync(join(out, 'trials.jsonl'), 'utf8').trim().split('\n').length, 1);
  });
  it('buildReportTables shows real Win%/MaxDD and reasoned dashes, never bare — over data', () => {
    const md = buildReportTables([
      { trial_id: 'base15', timeframe: '15', status: 'completed', net_pnl: -1011.01, gross_pnl: null, profit_factor: 0.629, total_trades: 13, win_rate_pct: 30.77, max_drawdown: 1309.79, avg_trade: -77.77 },
      { trial_id: 'base240', timeframe: '240', status: 'no-trades', empty_reason: 'no stats rendered (empty key_stats cards)' },
    ]);
    assert.match(md, /30\.77/); assert.match(md, /1309\.79/);
    assert.match(md, /no stats rendered/); assert.doesNotMatch(md, /— \|/);
  });
  it('csv escapes and keeps nulls empty', () => {
    const csv = buildCsv([{ trial_id: 'x,1', net_pnl: null, inputs_read_back: { rr: 2 } }]);
    assert.match(csv, /"x,1"/);
  });
  it('buildReportTables default title is strategy-agnostic (no MES1! hardcoding)', () => {
    const md = buildReportTables([{ trial_id: 't', timeframe: '5', status: 'completed', net_pnl: 1, total_trades: 1 }]);
    assert.match(md, /^# Sweep results/m);
    assert.doesNotMatch(md, /MES1/);
    const md2 = buildReportTables([{ trial_id: 't', timeframe: '5', status: 'completed', net_pnl: 1, total_trades: 1 }], { title: 'Custom IVB title' });
    assert.match(md2, /^# Custom IVB title/m);
  });
});

describe('getInputs core', () => {
  it('returns schema from injected evaluate', async () => {
    const evaluate = async () => ({ inputs: [{ id: 'in_0', value: 200, name: 'EMA length (trend filter)', type: 'int', options: null }], study_name: 'SwpManipSt' });
    const r = await getInputs({ entity_id: 'e1', _deps: { evaluate } });
    assert.equal(r.inputs[0].value, 200);
    assert.equal(r.study_name, 'SwpManipSt');
  });
});
