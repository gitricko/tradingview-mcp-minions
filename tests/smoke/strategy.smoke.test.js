import { describe, it, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installCdpMocks, resetCdpMocks, cleanupConnection } from '../helpers/mock-cdp.js';
import * as strategy from '../../src/core/strategy.js';

/**
 * Client-side (mockable) smoke tests for the deep-backtest range picker.
 * The real DOM contract was verified live; these tests lock in the failure
 * branches and the request→result contract, without a live TradingView.
 *
 * The page-side `evaluate` expressions are identified by a stable marker so
 * one mock answer table can serve a whole run regardless of call order.
 */
const noopClient = () => ({ Input: { dispatchMouseEvent: async () => {} }, close: async () => {} });

/** Classify a page-side expression by the marker it must contain. */
function classify(expr) {
  const s = expr.replace(/\s+/g, ' ');
  if (s.includes('marker:strategy-report-hook-scan')) return 'equityCurve';  // getDeepEquityCurve
  if (s.includes('legendRow-')) return 'legend';                  // getEquitySummary
  if (s.includes('__findPanel')) return 'scratch';                 // readDeepStats scrape
  if (s.includes('role="tab"')) return 'tabswitch';
  if (s.includes('var n = 0;')) return 'inputsProbe';          // inputs-mounted probe
  if (s.includes('first available')) return 'anchor';          // "Select first available date"
  if (s.includes('return document.activeElement === el')) return 'focus';
  if (s.includes('var arrows = [].slice.call')) return 'shownMonth';
  if (s.includes('var dir = "next"') || s.includes('var dir = "previous"')) return 'arrowClick';
  if (s.includes('var els = [].slice.call(document.querySelectorAll')) return 'dayClick';
  if (s.includes('setter.call(el,')) return 'setInput';
  if (s.includes('Select|S\u00e9lectionner')) return 'submitProbe';
  if (s.includes('Custom date range')) return 'customItem';
  if (s.includes('Open strategy report')) return 'ensurePanel';
  return 'rangeBtn';
}

/**
 * A scratch answer whose DISPLAYED range does NOT match the requested range,
 * so exercising the calendar path requires an explicit range difference.
 * The same-range short-circuit in setDeepBacktestRange reads the header via
 * readDeepStats, so a same-range scratch answer would (correctly) short-circuit
 * the calendar walk before it could reach its failure branches.
 */
const OTHER_RANGE = 'Feb 11, 2010 — Nov 27, 2026';
const otherRangeScratch = (overrides = {}) => ({
  ok: true, deep: true, mode: 'deep', range: OTHER_RANGE,
  key_stats: { 'Total PnL': '1.00USD' }, analysis_cards: {}, trade_count: '149',
  recomputing: false, source: 'dom',
  ...overrides,
});

/** Default answers for a clean run. Individual tests override specific tags. */
function baseAnswers(overrides = {}) {
  return {
    scratch: otherRangeScratch(),
    tabswitch: { ok: true, x: 1, y: 1, dpr: 1 },
    inputsProbe: 2,
    anchor: { ok: true },
    focus: true,
    shownMonth: { year: 2024, month: 1, arrow: 'Next month, February 2024' },
    arrowClick: true,
    dayClick: { ok: true, aria: 'Monday 1 January 2024' },
    setInput: { ok: true, value: '2024-01-01' },
    submitProbe: { from: '2024-01-01', to: '2024-12-31', hasSelect: true, selected: true, selectText: 'Select' },
    customItem: { ok: true, x: 5, y: 5, dpr: 1 },
    ensurePanel: { open: true },
    rangeBtn: { ok: true, x: 10, y: 10, dpr: 1 },
    ...overrides,
  };
}

describe('core/strategy.js — smoke', () => {
  beforeEach(() => { resetCdpMocks(); });
  after(async () => { resetCdpMocks(); await cleanupConnection(); });

  // ── R2 — strategy_set_deep_bt_range ────────────────────────────────

  it('test_setDeepBacktestRange_smoke_validates_ymd', async () => {
    await assert.rejects(
      () => strategy.setDeepBacktestRange({ from: '2024-1-1', to: '2024-12-31' }),
      /YYYY-MM-DD/,
    );
    await assert.rejects(
      () => strategy.setDeepBacktestRange({ from: '2024-01-01', to: 'tomorrow' }),
      /YYYY-MM-DD/,
    );
  });

  it('test_setDeepBacktestRange_smoke_fails_when_picker_button_missing', async () => {
    installCdpMocks({
      evaluate: async () => ({ ok: false, error: 'date range button not found in strategy tester' }),
    });
    const r = await strategy.setDeepBacktestRange({ from: '2024-01-01', to: '2024-12-31' });
    assert.equal(r.success, false);
    assert.match(r.error, /date range button not found/);
  });

  it('test_setDeepBacktestRange_smoke_modal_input_timeout', async () => {
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        if (tag === 'inputsProbe') return 0;
        return baseAnswers()[tag];
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestRange({ from: '2024-01-01', to: '2024-12-31' });
    assert.equal(r.success, false);
    assert.match(r.error, /modal did not open/);
  });

  it('test_setDeepBacktestRange_smoke_anchor_button_missing', async () => {
    installCdpMocks({
      evaluate: async (expr) => {
        const a = baseAnswers({ anchor: { ok: false, error: '"Select first available date" button not found' } });
        return a[classify(expr)];
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestRange({ from: '2024-01-01', to: '2024-12-31' });
    assert.equal(r.success, false);
    assert.match(r.error, /Select first available date/);
  });

  it('test_setDeepBacktestRange_smoke_day_cell_not_found', async () => {
    // Nothing else fails, so the run depends entirely on the day-cell click.
    installCdpMocks({
      evaluate: async (expr) => {
        const a = baseAnswers({ dayClick: { ok: false, error: 'day cell not found: Wednesday 1 January 2024' } });
        return a[classify(expr)];
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestRange({ from: '2024-01-01', to: '2024-12-31' });
    assert.equal(r.success, false);
    assert.match(r.error, /day cell not found/);
  });

  it('test_setDeepBacktestRange_smoke_select_stays_disabled', async () => {
    // shownMonth advances a month per call so the arrow walk converges; the
    // end date (2026-12-31) is then out of range and the submit probe
    // reports Select disabled — TradingView clamps it to the last bar.
    let monthCursor = { year: 2024, month: 1 };
    const nextMonth = () => {
      const cur = { ...monthCursor };
      monthCursor = monthCursor.month === 12
        ? { year: monthCursor.year + 1, month: 1 }
        : { year: monthCursor.year, month: monthCursor.month + 1 };
      return { ...cur, arrow: 'stub' };
    };
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        if (tag === 'shownMonth') return nextMonth();
        const a = baseAnswers({
          submitProbe: { from: '2024-01-01', to: '2026-11-27', hasSelect: true, selected: false, selectText: 'Select' },
        });
        return a[tag];
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestRange({ from: '2024-01-01', to: '2026-11-27' });
    assert.equal(r.success, false);
    assert.match(r.error, /Select button still disabled|outside the available chart range/);
    assert.equal(r.stage, 'select-disabled');
  });

  it('test_setDeepBacktestRange_smoke_happy_path', async () => {
    // shownMonth returns the month each date needs, so no arrow walking
    // happens. readDeepStats's scratch() is served a settled snapshot; two
    // identical reads satisfy the "stats settled" exit condition.
    //
    // The FIRST scratch read is the pre-walk snapshot whose displayed range
    // must DIFFER from the request (otherwise the same-range short-circuit
    // correctly turns this into a no-op and the calendar path is skipped);
    // every later read is the post-commit state showing the new range.
    const requested = ['2024-01-01', '2024-12-31'];
    let pickIdx = 0;
    let scratchCount = 0;
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        if (tag === 'shownMonth') {
          const date = requested[pickIdx++];
          const [y, m] = date.split('-').map(Number);
          return { year: y, month: m, arrow: 'stub' };
        }
        if (tag === 'inputsProbe') return 2;
        const a = baseAnswers();
        if (tag === 'scratch') {
          return scratchCount++ === 0
            ? a[tag]
            : { ...a[tag], range: 'Jan 1, 2024 — Dec 31, 2024' };
        }
        return a[tag] ?? undefined;
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestRange({ from: '2024-01-01', to: '2024-12-31' });
    assert.equal(r.success, true);
    assert.deepEqual(r.requested, { from: '2024-01-01', to: '2024-12-31' });
    assert.deepEqual(r.set_inputs, { from: '2024-01-01', to: '2024-12-31' });
    assert.equal(r.submit_button, 'Select');
    assert.match(r.display_range, /2024/);
    assert.equal(typeof r.evidence.stats_moved, 'boolean');
    assert.ok(r.evidence.before && r.evidence.after);
  });

  it('test_setDeepBacktestRange_smoke_same_range_is_a_verified_noop', async () => {
    // THE DEFECT THIS LOCKS: requesting the range the panel already displays
    // is not an error. The calendar walk could never change it and failed at
    // the still-disabled Select button, reporting "the requested dates are
    // outside the available chart range" — false for dates that are valid
    // and already active. Detect it from the panel header and short-circuit.
    const SAME = '2024-01-01';
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        if (tag === 'shownMonth') return { year: 2024, month: 1, arrow: 'stub' };
        if (tag === 'inputsProbe') return 2;
        // The panel DISPLAYS the requested range (both endpoints present).
        if (tag === 'scratch') {
          return { ok: true, deep: true, mode: 'deep', range: 'Jan 1, 2024 — Dec 31, 2024',
            key_stats: { 'Total PnL': '1.00USD' }, analysis_cards: {}, trade_count: '10',
            recomputing: false, source: 'dom' };
        }
        const a = baseAnswers();
        return a[tag] ?? undefined;
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestRange({ from: SAME, to: '2024-12-31' });
    assert.equal(r.success, true);
    assert.equal(r.noop, true);
    assert.equal(r.stats_moved, false);
    // The explanation must say nothing changed, never blame the dates.
    assert.match(String(r.note), /already (displays|active)/i);
    assert.doesNotMatch(String(r.note), /outside the available chart range/);
    assert.equal(r.evidence.stats_moved, false);
  });

  it('test_setDeepBacktestRange_smoke_never_claims_noop_without_reading_the_panel', async () => {
    // An unverifiable range is NOT a no-op: a claimed no-op that was never
    // verified is the false-success class. With the panel unreadable the
    // calendar walk must proceed and surface its REAL error/stage.
    // shownMonth advances a month per call so the arrow walk converges on
    // the requested end month and the submit probe can report Select disabled.
    let monthCursor = { year: 2024, month: 1 };
    const nextMonth = () => {
      const cur = { ...monthCursor };
      monthCursor = monthCursor.month === 12
        ? { year: monthCursor.year + 1, month: 1 }
        : { year: monthCursor.year, month: monthCursor.month + 1 };
      return { ...cur, arrow: 'stub' };
    };
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        if (tag === 'shownMonth') return nextMonth();
        if (tag === 'inputsProbe') return 2;
        // readDeepStats cannot read the header → the short-circuit must not fire.
        if (tag === 'scratch') return { ok: false, error: 'panel_not_open' };
        const a = baseAnswers({
          submitProbe: { from: '2024-01-01', to: '2026-11-27', hasSelect: true, selected: false, selectText: 'Select' },
        });
        return a[tag] ?? undefined;
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestRange({ from: '2024-01-01', to: '2026-11-27' });
    assert.notEqual(r.noop, true);
    assert.equal(r.success, false);
    // The genuine failure path keeps its real error and stage.
    assert.equal(r.stage, 'select-disabled');
    assert.match(String(r.error), /outside the available chart range/);
  });
});
/** Mock answers for the read/write tools (R1/R6/R3/R4). */
const readAnswers = {
  tabswitch: { ok: true, x: 1, y: 1, dpr: 1 },
  scratch: { ok: true, deep: true, mode: 'deep', range: 'Feb 11, 2010 — Nov 27, 2026',
    key_stats: { 'Total PnL': '-33,961.90USD', 'Profit factor': '0.909' },
    analysis_cards: { 'Max drawdown as % of initial capital': '48.59%' },
    trade_count: '1,775', recomputing: false, source: 'dom' },
};

describe('core/strategy.js — deep reads (smoke)', () => {
  beforeEach(() => { resetCdpMocks(); });
  after(async () => { resetCdpMocks(); await cleanupConnection(); });

  // ── R1 — strategy_read_deep_stats ─────────────────────────────────

  it('test_readDeepStats_smoke_returns_mode_tagged_cards', async () => {
    installCdpMocks({ evaluate: async (expr) => readAnswers[classify(expr)] });
    const r = await strategy.readDeepStats({});
    assert.equal(r.success, true);
    assert.equal(r.mode, 'deep');
    assert.equal(r.deep, true);
    assert.equal(r.key_stats['Total PnL'], '-33,961.90USD');
    assert.equal(r.trade_count, '1,775');
    assert.equal(r.recomputing, false);
    assert.equal(r.source, 'dom');
  });

  it('test_readDeepStats_smoke_never_returns_literal_undefined', async () => {
    // Cards whose value is missing mid-refresh must not serialise to
    // "undefined"; the card is dropped and recomputing is flagged instead.
    installCdpMocks({
      evaluate: async () => ({
        ok: true, deep: true, mode: 'deep', range: 'Feb 11, 2010 — Nov 27, 2026',
        key_stats: { 'Total PnL': '1.00USD' }, analysis_cards: {},
        trade_count: '5', recomputing: false, source: 'dom',
      }),
    });
    const r = await strategy.readDeepStats({});
    assert.doesNotMatch(JSON.stringify(r.key_stats), /undefined/);
  });

  it('test_readDeepStats_smoke_errors_when_panel_not_open', async () => {
    installCdpMocks({ evaluate: async () => ({ ok: false, error: 'panel_not_open' }) });
    const r = await strategy.readDeepStats({});
    assert.equal(r.success, false);
    assert.match(r.error, /Strategy Tester panel not open/);
  });

  // ── R6 — strategy_get_equity_summary ─────────────────────────────

  it('test_getEquitySummary_smoke_legend_values_only', async () => {
    installCdpMocks({
      evaluate: async (expr) => (classify(expr) === 'legend'
        ? { ok: true, deep: true, mode: 'deep',
          legend: { cumulative_pnl: '-33,961.90 USD', buy_and_hold: '-12,345.00 USD', margin_calls: '3' },
          source: 'dom' }
        : readAnswers[classify(expr)]),
    });
    const r = await strategy.getEquitySummary({});
    assert.equal(r.success, true);
    assert.equal(r.legend.cumulative_pnl, '-33,961.90 USD');
    assert.equal(r.legend.buy_and_hold, '-12,345.00 USD');
    assert.equal(r.legend.margin_calls, '3');
    assert.equal(r.mode, 'deep');
    // The equity curve series is explicitly out of scope for the legend read.
    assert.match(String(r.note), /curve/i);
  });

  // ── R5 — strategy_get_deep_equity_curve ───────────────────────────

  it('test_getDeepEquityCurve_smoke_returns_a_time_stamped_point_series', async () => {
    installCdpMocks({
      evaluate: async () => ({
        ok: true, curve_available: true, mode: 'deep', currency: 'USD',
        range: { from: '2015-01-01', to: '2016-06-30' },
        net_profit: -6886.19, buy_and_hold_return: 3846.15,
        equity: [
          { time_ms: 1420071660000, value: 0, high: 0, low: 0 },
          { time_ms: 1420072000000, value: 549.45, high: 549.45, low: 0 },
          { time_ms: 1467213300000, value: -6886.19, high: -6886.19, low: -6886.19 },
        ],
        equity_total_points: 3, equity_truncated: false,
        equity_first_ms: 1420071660000, equity_last_ms: 1467213300000, equity_last_value: -6886.19,
        source: 'report_hook',
      }),
    });
    const r = await strategy.getDeepEquityCurve({});
    assert.equal(r.success, true);
    assert.equal(r.curve_available, true);
    assert.equal(r.mode, 'deep');
    assert.ok(Array.isArray(r.equity) && r.equity.length === 3);
    // Every point is time-stamped and carries the high/low excursion.
    for (const p of r.equity) {
      assert.equal(typeof p.time_ms, 'number');
      assert.equal(typeof p.value, 'number');
      assert.equal(typeof p.high, 'number');
      assert.equal(typeof p.low, 'number');
    }
    assert.equal(r.equity_total_points, 3);
    assert.equal(r.equity_truncated, false);
    assert.equal(r.source, 'report_hook');
    // The series' last value is the deep-run total, so it reconciles with stats.
    assert.equal(r.equity_last_value, r.net_profit);
  });

  it('test_getDeepEquityCurve_smoke_reports_truncation_when_capped', async () => {
    installCdpMocks({
      evaluate: async () => ({
        ok: true, curve_available: true, mode: 'deep', currency: 'USD',
        net_profit: -6886.19,
        equity: [{ time_ms: 1, value: 0, high: 0, low: 0 }, { time_ms: 2, value: 10, high: 10, low: 0 }],
        equity_total_points: 284, equity_truncated: true,
        equity_first_ms: 1, equity_last_ms: 2, equity_last_value: 10,
        source: 'report_hook',
      }),
    });
    const r = await strategy.getDeepEquityCurve({ max_points: 2 });
    assert.equal(r.success, true);
    assert.equal(r.equity_truncated, true);
    assert.equal(r.equity_total_points, 284);
    assert.equal(r.equity.length, 2);
    assert.equal(r.equity_returned_points, 2);
    // A truncated run still hands back the full series' end unclipped...
    assert.equal(r.equity_last_ms, 2);
    // ...and says the window is NOT the final equity.
    assert.match(String(r.note), /truncat/i);
    assert.match(String(r.note), /NOT the final equity/i);
  });

  it('test_getDeepEquityCurve_smoke_never_fabricates_when_hook_unreachable', async () => {
    // No report hook in this build → the point series is unavailable. The tool
    // must return the DOM legend and say so, NOT an empty/invented curve.
    installCdpMocks({
      evaluate: async () => ({
        ok: true, curve_available: false, mode: 'deep',
        legend: { cumulative_pnl: '-5,937.07', buy_and_hold: '+12,087.90', margin_calls: null },
        source: 'dom_legend',
      }),
    });
    const r = await strategy.getDeepEquityCurve({});
    assert.equal(r.success, true);
    assert.equal(r.curve_available, false);
    assert.equal(r.source, 'dom_legend');
    assert.ok(!('equity' in r) || r.equity === undefined || r.equity === null, 'no point series is invented');
    assert.equal(r.legend.cumulative_pnl, '-5,937.07');
    // An explicit note that the curve is unavailable, not silently empty.
    assert.match(String(r.note), /not found|unavailable/i);
  });

  it('test_getDeepEquityCurve_smoke_errors_when_panel_not_open', async () => {
    installCdpMocks({ evaluate: async () => ({ ok: false, error: 'panel_not_open' }) });
    const r = await strategy.getDeepEquityCurve({});
    assert.equal(r.success, false);
    assert.match(r.error, /Strategy Tester panel not open/);
  });

  // ── R3 — strategy_get_deep_trades ────────────────────────────────

  it('test_getDeepTrades_smoke_empty_table', async () => {
    // A zero-trade range is a valid answer, but completeness is only claimed
    // when the panel's trade-count read AGREES (here it reports 0).
    installCdpMocks({
      evaluate: async (expr) => {
        const flat = expr.replace(/\s+/g, ' ');
        if (flat.includes('sc.scrollTop = Math.min')) return true;
        if (flat.includes('Trade number')) {
          return { ok: true, deep: true, mode: 'deep', rows: [], empty: true,
            headers: [], scroll: null, source: 'dom' };
        }
        if (flat.includes('__findPanel')) {
          return { ...readAnswers.scratch, range: 'Jan 1, 2024 — Jan 31, 2024', trade_count: '0' };
        }
        return readAnswers[classify(expr)];
      },
      getClient: noopClient,
    });
    const r = await strategy.getDeepTrades({ max_trades: 25 });
    assert.equal(r.success, true);
    assert.equal(r.empty, true);
    assert.equal(r.trade_count, 0);
    assert.deepEqual(r.trades, []);
    assert.equal(r.complete, true);
  });

  it('test_getDeepTrades_smoke_empty_table_without_a_confirmed_total_is_unverified', async () => {
    // An empty table while the panel reports trades (mid-recompute) must NOT
    // be reported as a complete zero-trade harvest.
    installCdpMocks({
      evaluate: async (expr) => {
        const flat = expr.replace(/\s+/g, ' ');
        if (flat.includes('sc.scrollTop = Math.min')) return true;
        if (flat.includes('Trade number')) {
          return { ok: true, deep: true, mode: 'deep', rows: [], empty: true,
            headers: [], scroll: null, source: 'dom' };
        }
        if (flat.includes('__findPanel')) {
          return { ...readAnswers.scratch, range: 'Feb 11, 2010 — Nov 27, 2026', trade_count: '149' };
        }
        return readAnswers[classify(expr)];
      },
      getClient: noopClient,
    });
    const r = await strategy.getDeepTrades({ max_trades: 25 });
    assert.equal(r.success, true);
    assert.equal(r.empty, true);
    assert.notEqual(r.complete, true);
    assert.match(String(r.note), /did not confirm|mid-recompute/i);
  });

  it('test_getDeepTrades_smoke_returns_rows_with_headers', async () => {
    // Rows are arrays indexed to the header columns (the panel's own shape).
    installCdpMocks({
      evaluate: async (expr) => {
        const flat = expr.replace(/\s+/g, ' ');
        if (flat.includes('sc.scrollTop = Math.min')) return true;
        if (flat.includes('Trade number')) {
          return { ok: true, deep: true, mode: 'deep', empty: false,
            headers: ['Trade number', 'Type', 'Net PnL'],
            rows: [['1', 'Long', '10.00USD'], ['2', 'Short', '-5.00USD']],
            scroll: null, source: 'dom' };
        }
        if (flat.includes('__findPanel')) {
          return { ...readAnswers.scratch, trade_count: '2' };
        }
        return readAnswers[classify(expr)];
      },
      getClient: noopClient,
    });
    const r = await strategy.getDeepTrades({ max_trades: 25 });
    assert.equal(r.success, true);
    assert.equal(r.trades.length, 2);
    // The panel's own order is NEWEST-FIRST, so trade 2 precedes trade 1
    // regardless of the order the rows were scraped in.
    assert.equal(r.trades[0]['Trade number'], '2');
    assert.equal(r.trades[0]['Net PnL'], '-5.00USD');
    assert.equal(r.trades[1]['Trade number'], '1');
    // Every row must carry the full header set — a shifted column is a bug.
    for (const h of r.headers) assert.ok(Object.prototype.hasOwnProperty.call(r.trades[0], h));
  });

  it('test_getDeepTrades_smoke_dedupes_virtualised_rows', async () => {
    // A virtualised table renders one window at a time: the first scrape sees
    // rows 1-3 and reports a scrollable container, then each scroll + re-read
    // widens the window, overlapping on both edges. The collector must de-dupe
    // so the overlapping rows cannot inflate the collection, and every row
    // within the cap must be returned exactly once.
    //
    // The loop alternates two page-side expressions: the row scrape and a
    // scroll-step probe (which moves the container and re-renders).
    const SCRAPE = 'Trade number';
    const SCROLL_STEP = 'sc.scrollTop = Math.min';
    const windows = [[1, 2, 3], [3, 4, 5], [5, 6], []];   // last window = empty
    let scrapeCount = 0;
    installCdpMocks({
      evaluate: async (expr) => {
        const flat = expr.replace(/\s+/g, ' ');
        if (flat.includes(SCROLL_STEP)) {
          return true;
        }
        if (flat.includes(SCRAPE)) {
          const nums = windows[Math.min(scrapeCount, windows.length - 1)];
          scrapeCount++;
          return { ok: true, deep: true, mode: 'deep', empty: nums.length === 0,
            headers: ['Trade number', 'Type', 'Net PnL'],
            rows: nums.map((n) => [String(n), 'Long', '1.00USD']),
            source: 'dom',
            scroll: { top: 0, height: 12, scrollHeight: 40 } };
        }
        if (flat.includes('__findPanel')) {
          // The panel's authoritative trade count (trade-count card): 6.
          return { ...readAnswers.scratch, trade_count: '6' };
        }
        return readAnswers[classify(expr)];
      },
      getClient: noopClient,
    });
    const r = await strategy.getDeepTrades({ max_trades: 25 });
    assert.equal(r.success, true);
    const ids = r.trades.map((t) => t['Trade number']).map(Number).sort((a, b) => a - b);
    // De-dupe: every collected id appears exactly once.
    assert.equal(new Set(ids).size, ids.length);
    // The overlapping windows must not lose or duplicate a trade.
    assert.deepEqual(ids, [1, 2, 3, 4, 5, 6]);
    assert.equal(r.trade_count, 6);
    // A complete harvest says so out loud.
    assert.equal(r.complete, true);
    assert.equal(r.missing_trades, 0);
    assert.equal(r.incomplete_reason, null);
    assert.match(String(r.note), /Complete harvest/);
    assert.ok(scrapeCount >= 2, 'expected the scroll loop to re-scrape at least once');
  });

  it('test_getDeepTrades_smoke_reports_an_incomplete_harvest_loudly', async () => {
    // THE DEFECT THIS LOCKS: a virtualised harvest that collects fewer rows
    // than the panel reports must NOT read as complete. success stays true
    // (the read worked), but complete:false names the gap and its reason.
    installCdpMocks({
      evaluate: async (expr) => {
        const flat = expr.replace(/\s+/g, ' ');
        if (flat.includes('sc.scrollTop = Math.min')) return true;
        if (flat.includes('Trade number')) {
          // The panel is parked at the BOTTOM: only the last window
          // (trades 10→1) is in the DOM, and it reports no scrollable
          // container, so the walk has nowhere to go. 10 rows collected
          // against a panel total of 149 must be flagged, not hidden.
          return { ok: true, deep: true, mode: 'deep', empty: false,
            headers: ['Trade number', 'Type', 'Net PnL'],
            rows: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => [String(n) + 'Long', 'Exit | Entry', '1.00USD']),
            scroll: null, source: 'dom' };
        }
        if (flat.includes('__findPanel')) {
          // The panel's authoritative trade count: 149 (not the row number
          // the old footer-regex scraped out of the trade list).
          return { ...readAnswers.scratch, range: 'Jan 1, 2015 — Jun 30, 2016', trade_count: '149' };
        }
        return readAnswers[classify(expr)];
      },
      getClient: noopClient,
    });
    const r = await strategy.getDeepTrades({ max_trades: 500 });
    assert.equal(r.success, true);
    assert.equal(r.trade_count, 149);
    assert.equal(r.collected, 10);
    assert.equal(r.complete, false);
    assert.equal(r.expected_trades, 149);
    assert.equal(r.missing_trades, 139);
    assert.ok(r.incomplete_reason, 'an incomplete harvest states why');
    assert.match(String(r.note), /INCOMPLETE harvest/);
    // The de-dupe itself was never wrong — every collected id is unique.
    const ids = r.trades.map((t) => t['Trade_number']);
    assert.equal(new Set(ids).size, ids.length);
  });

  it('test_getDeepTrades_smoke_rewinds_before_walking_the_virtualised_list', async () => {
    // The window Kendo renders FOLLOWS the scroll offset, so a walk that
    // starts where the panel happens to be parked silently skips everything
    // above it. A panel parked at the bottom must still yield the full set.
    //
    // The scrape reads rows for the container's CURRENT scrollTop, so the
    // mock can model the rewind: the first scrape is served the parked
    // position, and after the rewind expression the window moves to the top.
    let scrollTop = 14000;
    const SCROLLER = { height: 500, scrollHeight: 14776 };
    const rowAt = (top) => (top >= 13900
      ? [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]
      : (top <= 1200
        ? [149, 148, 147, 146, 145, 144, 143, 142, 141, 140]
        : [105, 104, 103, 102, 101, 100, 99, 98, 97, 96]));
    installCdpMocks({
      evaluate: async (expr) => {
        const flat = expr.replace(/\s+/g, ' ');
        if (flat.includes('sc.scrollTop = Math.min(sc.scrollHeight, sc.scrollTop')) {
          scrollTop = Math.min(SCROLLER.scrollHeight, scrollTop + SCROLLER.height * 2);
          return true;
        }
        if (flat.includes('var prev = sc.scrollTop;')) {
          // The rewind / restore helper: jump straight to a fixed offset.
          const m = flat.match(/sc\.scrollTop = (\d+);/);
          scrollTop = m ? Math.min(SCROLLER.scrollHeight, Number(m[1])) : scrollTop;
          return { prev: 14000, top: scrollTop, scrollHeight: SCROLLER.scrollHeight, clientHeight: SCROLLER.height };
        }
        if (flat.includes('Trade number')) {
          const nums = rowAt(scrollTop);
          return { ok: true, deep: true, mode: 'deep', empty: false,
            headers: ['Trade number', 'Type', 'Net PnL'],
            rows: nums.map((n) => [String(n) + 'Long', 'Exit | Entry', '1.00USD']),
            scroll: { top: scrollTop, height: SCROLLER.height, scrollHeight: SCROLLER.scrollHeight },
            source: 'dom' };
        }
        if (flat.includes('__findPanel')) {
          return { ...readAnswers.scratch, range: 'Jan 1, 2015 — Jun 30, 2016', trade_count: '149' };
        }
        return readAnswers[classify(expr)];
      },
      getClient: noopClient,
    });
    const r = await strategy.getDeepTrades({ max_trades: 5000 });
    assert.equal(r.success, true);
    // Without the rewind the harvest would be the 10 parked-bottom rows.
    assert.ok(r.unique_collected > 10, 'the rewind must widen the harvest beyond the parked window');
    const ids = r.trades.map((t) => Number(String(t['Trade_number']).replace('Long', '')));
    assert.ok(ids.includes(149), 'the FIRST trade is reachable after the rewind');
    assert.ok(ids.includes(1), 'the LAST trade is still reachable');
    // The output is the panel's own NEWEST-FIRST order, not the ingest
    // (scroll) order, so a mid-list start cannot reorder the result.
    assert.deepEqual(ids, [...ids].sort((a, b) => b - a));
  });

  // ── R4 — strategy_set_broker_settings ─────────────────────────────

  // The gear/dialog probe and the field-read probe are two distinct
  // expressions: `var inputs = dlg` opens the dialog, the other enumerates
  // its inputs.
  // `var inputs = dlg` opens the dialog; the other dialog expressions are the
  // per-field value probes (before-write and read-back) and the write probe,
  // all of which return a bare value string / { ok, value } — NOT an object
  // with a `fields` key (that is a different call entirely).
  const gearOrDialogue = (expr, fieldValue) => {
    const s = expr.replace(/\s+/g, ' ');
    if (s.includes('var inputs = dlg')) return { ok: true, already_open: true };
    if (s.includes('querySelectorAll(\'input\')')) return fieldValue;
    if (s.includes('setter.call(el,')) return { ok: true, value: fieldValue };
    if (s.includes('querySelectorAll(\'button\')')) return { ok: true, button: 'Ok', clicked: true };
    return null;
  };

  it('test_setBrokerSettings_smoke_requires_a_field', async () => {
    await assert.rejects(() => strategy.setBrokerSettings({}), /pass at least one of/);
  });

  it('test_setBrokerSettings_smoke_reports_mismatched_readback', async () => {
    // The write never lands: every value probe returns "0" while "3" was
    // requested, so the read-back disagrees and the dialog is not committed.
    installCdpMocks({
      evaluate: async (expr) => {
        const s = expr.replace(/\s+/g, ' ');
        // The write probe does take the value, but the read-back that follows
        // still reports the old one — the read-only disagreement case.
        if (s.includes('setter.call(el,')) return { ok: true, value: '0' };
        return gearOrDialogue(expr, '0') ?? readAnswers[classify(expr)];
      },
      getClient: noopClient,
    });
    const r = await strategy.setBrokerSettings({ slippage: '3' });
    assert.equal(r.success, false);
    assert.equal(r.committed, false);
    // A read-back that disagrees with the write must be reported, not hidden.
    assert.equal(r.mismatches.length, 1);
    assert.equal(r.mismatches[0].field, 'slippage');
    assert.equal(r.mismatches[0].requested, '3');
  });

  it('test_setBrokerSettings_smoke_commits_when_readback_matches', async () => {
    // The write lands on the first try and the read-back agrees, so the Ok
    // commit path is taken and no mismatch is reported.
    installCdpMocks({
      evaluate: async (expr) => gearOrDialogue(expr, '3') ?? readAnswers[classify(expr)],
      getClient: noopClient,
    });
    const r = await strategy.setBrokerSettings({ slippage: '3' });
    assert.equal(r.success, true);
    assert.equal(r.committed, true);
  });
});
