/**
 * Client-side (mockable) smoke tests for the deep-BT PRESET path
 * (setDeepBacktestPreset → strategy_set_deep_bt_preset). The live DOM
 * contract was verified by the scout probe against TradingView 3.5.1; these
 * tests lock in the failure branches and the request→result contract without
 * a live TradingView.
 *
 * The page-side `evaluate` expressions are identified by stable markers, the
 * same way tests/smoke/strategy.smoke.test.js classifies the calendar walk,
 * so one mock answer table can serve a whole run regardless of call order.
 */
import { describe, it, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installCdpMocks, resetCdpMocks, cleanupConnection } from '../helpers/mock-cdp.js';
import * as strategy from '../../src/core/strategy.js';

const noopClient = () => ({ Input: { dispatchMouseEvent: async () => {} }, close: async () => {} });

/** Classify a page-side expression by the marker it must contain. */
function classify(expr) {
  const s = expr.replace(/\s+/g, ' ');
  if (s.includes('__findPanel')) return 'scratch';                 // readDeepStats scrape
  if (s.includes('role="tab"')) return 'tabswitch';
  if (s.includes('Open strategy report')) return 'ensurePanel';
  if (s.includes('date range button not found in strategy tester')) return 'rangeBtn';
  // The preset-menu scrape must be SCOPED to the Testing-period popup
  // portal — a document-wide title scan regresses here.
  if (s.includes('[class*="contentDefaultAppearance" i]')) return 'menu';
  if (s.includes('[class*="title-" i]')) throw new Error('unscoped document-wide title scrape detected in page expression');
  return 'unknown';
}

/**
 * A scratch answer whose DISPLAYED range does NOT match any preset, so the
 * preset path is actually exercised. readDeepStats is the only thing that
 * reads the header, so every call must be served.
 */
const DEEP_RANGE = 'Feb 11, 2010 — Nov 27, 2026';
const deepScratch = (overrides = {}) => ({
  ok: true, deep: true, mode: 'deep', range: DEEP_RANGE,
  key_stats: { 'Total PnL': '-33,961.90USD', 'Profit factor': '0.909' },
  analysis_cards: {}, trade_count: '1,775',
  recomputing: false, source: 'dom',
  ...overrides,
});

/** Default answers for a clean run. Individual tests override specific tags. */
function baseAnswers(overrides = {}) {
  return {
    scratch: deepScratch(),
    tabswitch: { ok: true, x: 1, y: 1, dpr: 1 },
    ensurePanel: { open: true },
    rangeBtn: { ok: true, x: 10, y: 10, dpr: 1, text: DEEP_RANGE },
    // Seven menu rows in Testing-period order (current build): Available
    // chart range / Last 7 / Last 30 / Last 90 / Last 365 days / Entire
    // history / Custom date range. Rows are matched by LABEL, so the order
    // and any extra non-preset rows are irrelevant.
    menu: {
      count: 7,
      popup_found: true,
      items: [
        { label: 'Available chart range', x: 20, y: 20, dpr: 1 },
        { label: 'Last 7 days', x: 21, y: 21, dpr: 1 },
        { label: 'Last 30 days', x: 22, y: 22, dpr: 1 },
        { label: 'Last 90 days', x: 23, y: 23, dpr: 1 },
        { label: 'Last 365 days', x: 24, y: 24, dpr: 1 },
        { label: 'Entire history', x: 25, y: 25, dpr: 1 },
        { label: 'Custom date range', x: 26, y: 26, dpr: 1 },
      ],
    },
    ...overrides,
  };
}

/** Serve the default table (with overrides) for one call. */
function mockRun(overrides = {}) {
  installCdpMocks({
    evaluate: async (expr) => {
      const tag = classify(expr);
      if (tag === 'unknown') throw new Error('unclassified page expression: ' + expr.slice(0, 120));
      return baseAnswers(overrides)[tag];
    },
    getClient: noopClient,
  });
}

describe('core/strategy.js — deep-BT preset (smoke)', () => {
  beforeEach(() => { resetCdpMocks(); });
  after(async () => { resetCdpMocks(); await cleanupConnection(); });

  // ── Argument contract ────────────────────────────────────────────

  it('test_setDeepBacktestPreset_smoke_rejects_an_unknown_preset_without_touching_the_panel', async () => {
    // An invalid preset must fail before any CDP call: a mis-typed preset
    // silently mapping onto the wrong menu row would set a range the caller
    // never asked for.
    let evaluateCalls = 0;
    installCdpMocks({ evaluate: async () => { evaluateCalls += 1; return undefined; }, getClient: noopClient });
    await assert.rejects(
      () => strategy.setDeepBacktestPreset({ preset: 'last_42_days' }),
      /preset must be one of/,
    );
    await assert.rejects(() => strategy.setDeepBacktestPreset({}), /preset must be one of/);
    assert.equal(evaluateCalls, 0, 'a rejected preset performs no page-side work');
  });

  it('test_setDeepBacktestPreset_smoke_validates_the_preset_before_any_cdp_call', async () => {
    // The preset is validated first, so a typo can never be silently mapped
    // onto a neighbouring menu row (which would set a range nobody asked for).
    // A broken preset performs no page-side work, and the error names the
    // five accepted values.
    let evaluateCalls = 0;
    installCdpMocks({
      evaluate: async () => { evaluateCalls += 1; return { ok: true, x: 1, y: 1, dpr: 1, items: [] }; },
      getClient: noopClient,
    });
    await assert.rejects(
      () => strategy.setDeepBacktestPreset({ preset: 'last_42_days' }),
      /preset must be one of.*last_7_days.*last_365_days.*entire_history/s,
    );
    assert.equal(evaluateCalls, 0, 'a rejected preset performs no page-side work');
    // Every documented value is accepted (reaches the menu scan, then fails on
    // an empty menu — proving the argument itself was not the blocker). Fast
    // poll/timeout bounds so a call that DID reach the confirmation loop
    // would not burn the live 90 s deadline.
    const names = ['last_7_days', 'last_30_days', 'last_90_days', 'last_365_days', 'entire_history'];
    for (const preset of names) {
      mockRun({ menu: { count: 0, popup_found: true, items: [] } });
      const r = await strategy.setDeepBacktestPreset({ preset, poll_ms: 50, confirm_timeout_ms: 400 });
      assert.equal(r.success, false);
      assert.equal(r.preset, preset);
      assert.equal(r.stage, 'menu-items', 'a valid preset must reach the menu scan');
    }
  });

  // Short poll/confirm bounds for tests that deliberately never confirm.
  const FAST = { poll_ms: 50, confirm_timeout_ms: 400 };

  // ── Failure branches ──────────────────────────────────────────────

  it('test_setDeepBacktestPreset_smoke_fails_when_picker_button_missing', async () => {
    mockRun({ rangeBtn: { ok: false, error: 'date range button not found in strategy tester' } });
    const r = await strategy.setDeepBacktestPreset({ preset: 'last_90_days' });
    assert.equal(r.success, false);
    assert.match(r.error, /date range button not found/);
    assert.equal(r.stage, 'range-button');
    assert.equal(r.preset, 'last_90_days');
  });

  it('test_setDeepBacktestPreset_smoke_fails_when_the_menu_did_not_open', async () => {
    mockRun({ menu: { count: 0, popup_found: true, items: [] } });
    const r = await strategy.setDeepBacktestPreset({ preset: 'last_90_days' });
    assert.equal(r.success, false);
    assert.equal(r.stage, 'menu-items');
    assert.match(r.error, /Testing-period menu did not open/);
  });

  it('test_setDeepBacktestPreset_smoke_fails_when_the_popup_container_is_absent', async () => {
    // The range button was clicked but the Testing-period popup portal never
    // appeared (wrong button, closed menu, build change): report it as its
    // own stage instead of scanning the document.
    mockRun({ menu: { count: 0, popup_found: false, items: [] } });
    const r = await strategy.setDeepBacktestPreset({ preset: 'last_90_days' });
    assert.equal(r.success, false);
    assert.equal(r.stage, 'menu-popup');
    assert.match(r.error, /popup container not found/);
  });

  it('test_setDeepBacktestPreset_smoke_fails_loudly_when_the_label_is_absent', async () => {
    // A build whose Testing-period menu lacks the requested row must error
    // with the labels it DID see — never click a positional neighbour.
    mockRun({ menu: { count: 3, popup_found: true, items: [
      { label: 'Available chart range', x: 20, y: 20, dpr: 1 },
      { label: 'Last 7 days', x: 21, y: 21, dpr: 1 },
      { label: 'Last 30 days', x: 22, y: 22, dpr: 1 },
    ] } });
    const r = await strategy.setDeepBacktestPreset({ preset: 'entire_history' });
    assert.equal(r.success, false);
    assert.equal(r.stage, 'menu-label');
    assert.match(r.error, /no row labeled "Entire history"/);
    assert.deepEqual(r.menu_items, ['Available chart range', 'Last 7 days', 'Last 30 days']);
  });

  it('test_setDeepBacktestPreset_smoke_never_clicks_when_the_menu_has_150_unrelated_titles', async () => {
    // THE DEFECT THIS LOCKS: on the current build a document-wide
    // [class*="title-"] scrape matches ~150 elements (indicator inputs,
    // panel cards) and positional clicks land on the wrong row. The scrape
    // is scoped to the popup portal, so a menu snapshot with ONLY the real
    // preset rows is the only thing that can produce a click — and a preset
    // absent from THAT snapshot errors instead of clicking by position.
    const mouse = [];
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        if (tag === 'menu') {
          // Scoped popup with just two rows — no "Last 90 days" anywhere.
          return { count: 2, popup_found: true, items: [
            { label: 'Available chart range', x: 20, y: 20, dpr: 1 },
            { label: 'Last 7 days', x: 21, y: 21, dpr: 1 },
          ] };
        }
        return baseAnswers()[tag];
      },
      getClient: async () => ({
        Input: { dispatchMouseEvent: async (a) => { mouse.push(a); } },
        close: async () => {},
      }),
    });
    const r = await strategy.setDeepBacktestPreset({ preset: 'last_90_days', ...FAST });
    assert.equal(r.success, false);
    assert.equal(r.stage, 'menu-label');
    // No click may land on any menu-row coordinates (20,20 / 21,21): the
    // only mouse events are the opener-less range button (10,10).
    const menuClicks = mouse.filter(m => m.type === 'mousePressed' && ((m.x === 20 && m.y === 20) || (m.x === 21 && m.y === 21)));
    assert.equal(menuClicks.length, 0, 'an unmatched preset must not click by position');
  });

  it('test_setDeepBacktestPreset_smoke_fails_when_a_closed_panel_has_no_opener', async () => {
    // The panel is closed AND the open-strategy-report control is absent, so
    // there is nothing to drive — report it, never claim a range was set.
    mockRun({
      ensurePanel: { open: false, error: 'panel closed and no "Open strategy report" button found' },
    });
    const r = await strategy.setDeepBacktestPreset({ preset: 'last_7_days' });
    assert.equal(r.success, false);
    assert.match(r.error, /Open strategy report/);
  });

  it('test_setDeepBacktestPreset_smoke_opens_a_closed_panel_via_the_report_button', async () => {
    // The panel shell is absent → the tool must click the opener with a real
    // mouse event and continue, not bail out.
    const mouse = [];
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        if (tag === 'ensurePanel') {
          return { open: false, x: 300, y: 900, dpr: 2 };
        }
        return baseAnswers()[tag];
      },
      getClient: async () => ({
        Input: { dispatchMouseEvent: async (a) => { mouse.push(a); } },
        close: async () => {},
      }),
    });
    const r = await strategy.setDeepBacktestPreset({ preset: 'entire_history', ...FAST });
    assert.equal(r.success, false);
    // A closed panel cannot confirm the new range unless a fresh read works,
    // so the mock keeps reporting the pre-click range; the point of this test
    // is that the OPENER was clicked, not the final range.
    assert.equal(r.stage, 'confirm-range');
    assert.equal(r.before_range, DEEP_RANGE);
    // Device-pixel coordinates (CSS px × 2), and a pressed/released pair for
    // the opener, then the same pair for the range button and the menu item.
    // (readDeepStats's summary-tab switch also sends mouse events first, so
    // the opener is located by its coordinates rather than by position.)
    assert.ok(mouse.length >= 6, 'the opener, range button and preset row were each really clicked');
    assert.deepEqual(
      mouse.find(m => m.type === 'mousePressed' && m.x === 600 && m.y === 1800),
      { type: 'mousePressed', x: 600, y: 1800, button: 'left', buttons: 1, clickCount: 1 },
    );
    assert.deepEqual(
      mouse.find(m => m.type === 'mouseReleased' && m.x === 600 && m.y === 1800),
      { type: 'mouseReleased', x: 600, y: 1800, button: 'left' },
    );
    // The preset row itself was reached with its own real mouse event. The
    // mocked menu labels "Entire history" at (25,25), so a click at those
    // coordinates is the labelled row, chosen by label not position.
    const presetClicks = mouse.filter(m => m.type === 'mousePressed' && m.x === 25 && m.y === 25);
    assert.equal(presetClicks.length, 1, 'the labelled preset menu row was clicked with a real mouse event');
  });

  it('test_setDeepBacktestPreset_smoke_fails_when_the_header_never_shows_the_preset', async () => {
    // THE DEFECT THIS LOCKS: a click is not a confirmation. If the panel
    // header still shows the old range after the preset item was clicked, the
    // call must fail rather than report success from the click alone.
    mockRun();   // scratch always reports the pre-click DEEP_RANGE
    const r = await strategy.setDeepBacktestPreset({ preset: 'last_90_days', poll_ms: 50, confirm_timeout_ms: 400 });
    assert.equal(r.success, false);
    assert.equal(r.stage, 'confirm-range');
    assert.match(r.error, /still shows/);
    assert.equal(r.display_range, DEEP_RANGE);
    assert.equal(r.before_range, DEEP_RANGE);
    // The clicked row is still reported, so the caller can see what was tried.
    assert.deepEqual(r.menu_item, { label: 'Last 90 days' });
  });

  it('test_setDeepBacktestPreset_smoke_reports_the_preset_row_it_clicked_by_label', async () => {
    // The row is chosen by LABEL, not by position: each preset must map to
    // its own labelled row. A REORDERED menu still selects the right row,
    // which is exactly what a positional scrape cannot do.
    const fast = { poll_ms: 50, confirm_timeout_ms: 400 };
    mockRun();
    const ninety = await strategy.setDeepBacktestPreset({ preset: 'last_90_days', ...fast });
    assert.equal(ninety.success, false);   // header never changed (mock keeps the old range)
    assert.deepEqual(ninety.menu_item, { label: 'Last 90 days' });
    resetCdpMocks();
    // Reordered menu: "Entire history" first, "Last 90 days" last.
    mockRun({ menu: { count: 3, popup_found: true, items: [
      { label: 'Entire history', x: 30, y: 30, dpr: 1 },
      { label: 'Available chart range', x: 31, y: 31, dpr: 1 },
      { label: 'Last 90 days', x: 32, y: 32, dpr: 1 },
    ] } });
    const entire = await strategy.setDeepBacktestPreset({ preset: 'entire_history', ...fast });
    assert.deepEqual(entire.menu_item, { label: 'Entire history' });
    resetCdpMocks();
    mockRun();
    const seven = await strategy.setDeepBacktestPreset({ preset: 'last_7_days', ...fast });
    assert.deepEqual(seven.menu_item, { label: 'Last 7 days' });
  });

  // ── Happy path ────────────────────────────────────────────────────

  it('test_setDeepBacktestPreset_smoke_confirms_by_reading_the_range_back', async () => {
    // Before the click the panel shows the Feb 2010 — Nov 2026 deep range;
    // after it the header reads "Last 90 days" and the stats moved. Success
    // comes from that read-back, not from the click.
    let scratchCount = 0;
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        const a = baseAnswers();
        if (tag === 'scratch') {
          return scratchCount++ === 0
            ? a[tag]
            : deepScratch({ range: 'Last 90 days', key_stats: { 'Total PnL': '+2,376.18USD', 'Profit factor': '1.822' }, trade_count: '25' });
        }
        return a[tag];
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestPreset({ preset: 'last_90_days', poll_ms: 50, confirm_timeout_ms: 4000 });
    assert.equal(r.success, true);
    assert.equal(r.preset, 'last_90_days');
    assert.equal(r.display_range, 'Last 90 days');
    assert.equal(r.mode, 'deep');
    // The evidence is a real before/after, not a post-click-only claim.
    assert.equal(r.evidence.stats_moved, true);
    assert.equal(r.evidence.before.range, DEEP_RANGE);
    assert.equal(r.evidence.after.range, 'Last 90 days');
    assert.equal(r.evidence.before.total_pnl, '-33,961.90USD');
    assert.equal(r.evidence.after.total_pnl, '+2,376.18USD');
    assert.equal(r.evidence.before.trade_count, '1,775');
    assert.equal(r.evidence.after.trade_count, '25');
  });

  it('test_setDeepBacktestPreset_smoke_entire_history_is_verified_against_its_own_label', async () => {
    // Each preset is confirmed against its OWN header text: a "Last 90 days"
    // header must not satisfy an entire_history request.
    let scratchCount = 0;
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        const a = baseAnswers();
        if (tag === 'scratch') {
          return scratchCount++ === 0
            ? a[tag]
            : deepScratch({ range: 'Last 90 days' });
        }
        return a[tag];
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestPreset({ preset: 'entire_history', poll_ms: 50, confirm_timeout_ms: 400 });
    assert.equal(r.success, false);
    assert.equal(r.stage, 'confirm-range');
    assert.match(r.error, /Last 90 days/);
  });

  it('test_setDeepBacktestPreset_smoke_entire_history_confirms_a_concrete_date_range', async () => {
    // Live-verified behavior: the "Entire history" preset does NOT leave the
    // literal word "history" in the header — TradingView renders concrete
    // dates (e.g. "Feb 11, 2010 — Nov 27, 2026"). A confirmed change to a
    // concrete year-range, different from the pre-click range, is therefore
    // the read-back proof for this preset (not for the days presets, which
    // keep their literal "Last N days" labels).
    let scratchCount = 0;
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        const a = baseAnswers();
        if (tag === 'scratch') {
          // After the click the "Entire history" preset resolves to a
          // concrete date range that DIFFERS from the pre-click one (both
          // concrete here, proving a concrete→concrete change confirms).
          return scratchCount++ === 0
            ? a[tag]
            : deepScratch({ range: 'Feb 11, 2010 — Dec 31, 2026', key_stats: { 'Total PnL': '+1.00USD', 'Profit factor': '1.1' }, trade_count: '42' });
        }
        return a[tag];
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestPreset({ preset: 'entire_history', poll_ms: 50, confirm_timeout_ms: 4000 });
    assert.equal(r.success, true);
    assert.equal(r.display_range, 'Feb 11, 2010 — Dec 31, 2026');
    assert.equal(r.evidence.stats_moved, true);
  });

  it('test_setDeepBacktestPreset_smoke_waits_out_an_in_flight_recompute', async () => {
    // A deep re-run briefly reports recomputing:true, and the stats are still
    // the OLD values at that point. Neither must be read as the final state:
    // the poll keeps going and only a settled, range-matching read confirms.
    let scratchCount = 0;
    installCdpMocks({
      evaluate: async (expr) => {
        const tag = classify(expr);
        const a = baseAnswers();
        if (tag === 'scratch') {
          scratchCount += 1;
          if (scratchCount === 1) return a[tag];                       // before
          if (scratchCount === 2) return deepScratch({ range: 'Last 7 days', recomputing: true });
          if (scratchCount === 3) return deepScratch({ range: 'Last 7 days', key_stats: { 'Total PnL': 'undefined' } });  // mid-rerun
          return deepScratch({ range: 'Last 7 days', key_stats: { 'Total PnL': '+10.00USD' }, trade_count: '3' });      // settled
        }
        return a[tag];
      },
      getClient: noopClient,
    });
    const r = await strategy.setDeepBacktestPreset({ preset: 'last_7_days', poll_ms: 50, confirm_timeout_ms: 4000 });
    assert.equal(r.success, true);
    assert.equal(r.display_range, 'Last 7 days');
    // The settled value is reported, never a mid-refresh "undefined".
    assert.equal(r.evidence.after.total_pnl, '+10.00USD');
    assert.doesNotMatch(JSON.stringify(r), /"undefined"/);
    assert.ok(scratchCount >= 3, 'the recomputing reads were polled through');
  });
});