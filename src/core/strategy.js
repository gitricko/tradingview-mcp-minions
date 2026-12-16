/**
 * Strategy Tester surface beyond what data.js / chart.js expose.
 *
 * Two families live here:
 *
 *  1. WRITE — setDeepBacktestRange() drives the Premium Deep Backtesting
 *     calendar picker in the Strategy Tester header; setDeepBacktestPreset()
 *     takes the cheaper preset path in the same Testing-period menu.
 *  2. DEEP READ / panel WRITE — readDeepStats(), getDeepTrades(),
 *     getEquitySummary(), setBrokerSettings().
 *
 * WHY THE DEEP READS SCRAPE THE PANEL DOM (verified, not theoretical):
 * while a deep backtest runs, the DOM panel and the chart model's
 * `_reportData` hold DIFFERENT numbers at the SAME time. Live instance on
 * TradingView 3.5.1 with the DEEP badge on:
 *
 *   DOM panel   : -33,961.90 USD, 1775 trades, PF 0.909, Feb 2010 → Nov 2026
 *   _reportData :  +2,376.18 USD,    25 trades, PF 1.822, 2026-08-31 → 2026-11-27
 *
 * They converge exactly once a STANDARD range ("Last 90 days") is selected,
 * which proves the divergence is MODE, not staleness: the internal API is
 * hard-wired to the standard backtest while the panel shows the deep one.
 * So data_get_strategy_results / data_get_trades / data_get_equity can never
 * see a Premium deep run; the panel DOM is the only deep surface. Every read
 * here reports the mode it observed plus the date range, so a caller can
 * never silently mix a deep read with a standard one.
 *
 * TradingView 3.5.1 selector notes (the shipped 2026 selectors are stale):
 *  - panel root: `[class*="reportShell-<hash>"]` inside
 *    `.bottom-widgetbar-content.backtesting`. The older
 *    `[class*="strategy-tester" i]` family matches nothing.
 *  - key-stat cards: `[class*="title-<hash>"]` is the LABEL; the value is a
 *    sibling of the label up to 3 ancestor levels (the card itself holds
 *    only the label — a naive `card.innerText` returns the label alone).
 *  - the DEEP badge is the literal word `DEEP` in the panel root's innerText.
 *  - calendar day cells must be matched on `aria-label`
 *    ("Sunday 1 January 2023"); the `another-month-*` class is unreliable.
 *  - the calendar month is readable ONLY from the arrow's aria-label
 *    ("Next month, January 2023"); there is no month/year picker, so
 *    reaching an arbitrary month means clicking prev/next N times.
 *  - interactions use real CDP Input.dispatchMouseEvent, not `.click()`:
 *    a stray `.click()` on the range button collapses the panel.
 *
 * Ported from jacktradesnq fork (commit 7c5b6c2, May 2026) for the range
 * picker; the read/write helpers are new for 3.5.1. _deps DI pattern +
 * safeString interpolation; locale tolerant where the UI strings allow it.
 */
import { evaluate as _evaluate, getClient as _getClient } from '../connection.js';

function _resolve(deps) {
  return {
    evaluate: deps?.evaluate || _evaluate,
    getClient: deps?.getClient || _getClient,
  };
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Deep-BT presets of the Testing-period menu (verified live against the
 * current TradingView Desktop build):
 *
 *   0 Available chart range / 1 Last 7 days / 2 Last 30 days / 3 Last 90 days /
 *   4 Last 365 days / 5 Entire history / 6 Custom date range
 *
 * Each preset is matched to its menu ROW by structure: the row's visible
 * label must start with (and equal, modulo whitespace) the expected label,
 * case-insensitively. Position is only used as a tie-break among identical
 * labels; a missing or ambiguous label match is an error, never a positional
 * click. `verify` names what the panel header shows AFTER the click, so
 * success is confirmed by reading the range back rather than trusting it.
 */
const DEEP_BT_PRESETS = {
  // The days presets render their literal name in the header range label, so
  // matching it is the strongest confirmation.
  last_7_days: { label: 'last 7 days', verify: 'Last 7 days' },
  last_30_days: { label: 'last 30 days', verify: 'Last 30 days' },
  last_90_days: { label: 'last 90 days', verify: 'Last 90 days' },
  last_365_days: { label: 'last 365 days', verify: 'Last 365 days' },
  // "Entire history" renders as CONCRETE dates in the header (verified live:
  // "Feb 11, 2010 — Nov 27, 2026"), never the literal string — so a confirmed
  // change to a concrete year-range, different from the pre-click range,
  // counts as the read-back proof.
  entire_history: { label: 'entire history', verify: 'Entire history', allowConcrete: true },
};

// ── Page-side helpers ──────────────────────────────────────────────────────
// Inlined into every CDP expression so each evaluate() is self-contained.

/** Locate the Strategy Tester panel root, or null. */
const FIND_PANEL_SRC = `
  function __findPanel() {
    var shell = document.querySelector('[class*="reportShell-" i]');
    if (shell && shell.offsetParent !== null) return shell;
    var bt = document.querySelector('.bottom-widgetbar-content.backtesting');
    if (bt) {
      var inner = bt.querySelector('[class*="reportShell-" i]');
      if (inner && inner.offsetParent !== null) return inner;
    }
    return null;
  }
`;

/** Drop NBSP/thin-space and reject placeholder-ish values. */
const CLEAN_SRC = `
  function __clean(v) {
    if (v === null || v === undefined) return null;
    var t = String(v).replace(/[\u00a0\u202f]/g, ' ').trim();
    if (!t) return null;
    // TradingView renders an in-flight stat as the literal word "undefined"
    // (and sometimes an em/en-dash placeholder). These mean NO VALUE, not a
    // value — treat them as absent so a caller can never store "undefined".
    if (t === 'undefined' || t === 'NaN') return null;
    if (/^[-\u2013\u2014]+$/.test(t)) return null;
    if (/^n\\/a$/i.test(t)) return null;
    return t;
  }
`;

/** The panel root's innerText, or ''. */
const PANEL_TEXT_SRC = `
  function __panelText(shell) {
    return (shell && shell.innerText ? shell.innerText : '').replace(/\u00a0/g, ' ');
  }
`;

/**
 * Scrape every visible key-stat card as {label, value} pairs. The value is a
 * sibling of the `title-<hash>` label up to 3 ancestor levels.
 */
const READ_CARDS_SRC = `
  function __readCards(shell) {
    var out = [];
    // Scope the sweep to the panel: the same ".title-<hash>" class is used
    // elsewhere in the app (chart legend, data window), and a document-wide
    // query mixes those rows into the stats.
    var scope = shell || document;
    var titles = scope.querySelectorAll('[class*="title-" i]');
    for (var i = 0; i < titles.length; i++) {
      var t = titles[i];
      if (t.offsetParent === null) continue;
      // Must be inside the Strategy Tester panel, not another widget.
      if (shell && !t.closest('[class*="reportShell-" i]')) continue;
      var label = (t.textContent || '').replace(/[\u00a0\u202f]/g, ' ').trim();
      if (!label || label.length > 80) continue;
      var row = t.parentElement, value = null;
      for (var d = 0; d < 3 && row; d++) {
        var kids = row.children;
        for (var k = 0; k < kids.length; k++) {
          if (kids[k] === t) continue;
          var tx = __clean(kids[k].innerText);
          if (tx && tx !== label && tx.length < 60 && !value) value = tx;
        }
        if (value) break;
        row = row.parentElement;
      }
      out.push({ label: label, value: value });
    }
    return out;
  }
`;

export { FIND_PANEL_SRC, CLEAN_SRC, PANEL_TEXT_SRC, READ_CARDS_SRC };

export async function setDeepBacktestRange({ from, to, _deps } = {}) {
  if (!YMD.test(String(from || '')) || !YMD.test(String(to || ''))) {
    throw new Error('from and to must be YYYY-MM-DD strings.');
  }
  if (from > to) throw new Error('from must be on or before to.');
  const { evaluate, getClient } = _resolve(_deps);

  // ── Step 0 — same-range short-circuit ────────────────────────────────
  // Asking for the range that is already displayed is NOT an error: the
  // dates are valid and inside the available range, nothing would change.
  // Walking the calendar anyway takes 13 month-steps, then fails at the
  // still-disabled Select button (Day cells never enable because the panel
  // already holds that range), and the calendar path reports the failure as
  // "the requested dates are outside the available chart range" — a FALSE
  // claim about valid dates. Detect the already-set range from the panel
  // header (readDeepStats, i.e. the DISPLAYED range — never the request
  // values alone) and short-circuit with success:true, noop:true.
  //
  // A no-op is only claimed when the range could actually be read. If the
  // panel is closed or a read fails, we do NOT know what is displayed, so
  // the calendar walk proceeds and its real error is reported instead — a
  // claimed no-op that was never verified is the false-success class this
  // tool is removing.
  const wantFrom = new Date(from + 'T00:00:00Z')
    .toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
  const wantTo = new Date(to + 'T00:00:00Z')
    .toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });

  const matchRange = (text) => {
    if (!text) return false;
    // Normalise the panel's own separators (em/en dash, NBSP) and whitespace.
    const t = String(text).replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
    // "Jan 1, 2015 — Jun 30, 2016": both endpoints must appear. TradingView
    // renders a custom range with the same "Mon D, YYYY" shape, so a plain
    // substring test is enough; ranges shorter than a month are excluded by
    // requiring BOTH endpoints to match.
    return t.includes(wantFrom) && t.includes(wantTo);
  };

  const currentRange = await readDeepStats({ wait: false, _deps });
  if (currentRange.success && matchRange(currentRange.range)) {
    return {
      success: true,
      noop: true,
      stats_moved: false,
      requested: { from, to },
      display_range: currentRange.range,
      mode: currentRange.mode,
      evidence: {
        before: { range: currentRange.range, trade_count: currentRange.trade_count ?? null },
        after: { range: currentRange.range, trade_count: currentRange.trade_count ?? null },
        stats_moved: false,
        note: 'No calendar interaction was performed: the requested range already matches the range displayed in the Strategy Tester header, so there was nothing to change.',
      },
      note: `No-op: the panel already displays ${wantFrom} — ${wantTo}; the requested range is inside the available chart range and is already active, so no change was made.`,
    };
  }

  // ── Verified calendar-walk algorithm (live-verified against TV 3.5.1) ──
  // The shipped 2026 implementation was a no-op against TV 3.5.1 for three
  // confirmed reasons:
  //   1. stale container selector — the panel is now `[class*="reportShell-"]`
  //      inside `.bottom-widgetbar-content.backtesting`; the old
  //      `[class*="strategy-tester" i]` selectors match nothing.
  //   2. the missing "Custom date range" menu step — the range button opens a
  //      Testing-period menu; the calendar modal only mounts after that item
  //      is clicked.
  //   3. `Select` stays aria-disabled=true until a calendar DAY CELL is
  //      clicked — filling the two YYYY-MM-DD text fields alone is rejected.
  // Plus two walk-time hazards:
  //   - there is no month/year picker; reaching an arbitrary month means
  //     clicking the prev/next arrows N times, and the displayed month is
  //     readable only from the arrow's aria-label ("Next month, March 2010").
  //   - day cells must be matched on aria-label ("Sunday 1 January 2023");
  //     the `another-month-*` class flag is inverted/unreliable.
  //   - the calendar jumps to the END month after the start day is picked,
  //     so every month read must be re-taken after each click.


  // Page-side helpers for the calendar modal (verified live on TV 3.5.1).

  // Native-setter write + React-friendly events. One field per evaluate: a
  // combined write gets clobbered by TradingView's re-render.
  const setDateInput = (index, value) => evaluate(`
    (function() {
      var ins = [].slice.call(document.querySelectorAll('input[placeholder="YYYY-MM-DD"]'))
        .filter(function (i) { return i.offsetParent !== null; });
      var el = ins[${index}];
      if (!el) return { ok: false, error: 'visible date input #${index} not found' };
      el.focus();
      var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      return { ok: true, value: el.value };
    })()
  `);

  // Click a calendar day cell by aria-label ("Wednesday 1 December 2024").
  // Matched on the full label because the `another-month-*` class is
  // inverted/unreliable and the visible text is just the day number.
  const clickDayCell = (ariaLabel) => evaluate(`
    (function() {
      var target = ${JSON.stringify(ariaLabel)};
      var els = [].slice.call(document.querySelectorAll('button, [role="button"]'));
      for (var i = 0; i < els.length; i++) {
        if (els[i].offsetParent === null) continue;
        var aria = els[i].getAttribute('aria-label') || '';
        if (aria !== target) continue;
        els[i].click();
        return { ok: true, aria: aria };
      }
      return { ok: false, error: 'day cell not found: ' + target };
    })()
  `);

  // Which field the calendar is currently editing (start=0 / end=1). The
  // visible day grid follows the field with focus, so this is what decides
  // which month is on screen.

  // The month shown by the calendar, read from the flip arrow's aria-label:
  // "Next month, March 2010" => February 2010; "Previous month, ..." => +1.
  const shownMonth = () => evaluate(`
    (function() {
      var arrows = [].slice.call(document.querySelectorAll('button, [role="button"]'));
      for (var i = 0; i < arrows.length; i++) {
        if (arrows[i].offsetParent === null) continue;
        var aria = arrows[i].getAttribute('aria-label') || '';
        var m = aria.match(/^(Next|Previous)\\s+month,\\s+(.+?)\\s+((?:19|20)\\d{2})$/i);
        if (!m) continue;
        var dir = m[1].toLowerCase() === 'next' ? -1 : 1;
        var mon = { january: 1, jan: 1, february: 2, feb: 2, march: 3, mars: 3,
          april: 4, avr: 4, avril: 4, may: 5, mai: 5, june: 6, juin: 6,
          july: 7, juil: 7, juillet: 7, august: 8, aout: 8, aoo\\u00fbt: 8,
          sep: 9, sept: 9, september: 9, septembre: 9, october: 10, oct: 10,
          octobre: 10, november: 11, nov: 11, novembre: 11, december: 12,
          dec: 12, decembre: 12 }[m[2].toLowerCase().normalize('NFD')
            .replace(/[\\u0300-\\u036f]/g, '').replace(/[.,]$/, '')];
        if (!mon) continue;
        var idx = Number(m[3]) * 12 + (mon - 1) + dir;
        return { year: Math.floor(idx / 12), month: (idx % 12) + 1, arrow: aria };
      }
      return null;
    })()
  `);

  // Walk the calendar to (y, m) using the flip arrows. Re-reads the month
  // after every click — a stale read walks the wrong way.
  const walkToMonth = async (y, m) => {
    for (let steps = 0; steps < 400; steps++) {
      const cur = await shownMonth();
      if (!cur) return { ok: false, error: 'calendar flip arrows not found — cannot walk to the target month' };
      const delta = (y - cur.year) * 12 + (m - cur.month);
      if (delta === 0) return { ok: true, steps };
      const ok = await evaluate(`
        (function() {
          var dir = ${delta > 0 ? '"next"' : '"previous"'};
          var els = [].slice.call(document.querySelectorAll('button, [role="button"]'));
          for (var i = 0; i < els.length; i++) {
            if (els[i].offsetParent === null) continue;
            var aria = els[i].getAttribute('aria-label') || '';
            if (aria.toLowerCase().indexOf(dir + ' month,') === 0) { els[i].click(); return true; }
          }
          return false;
        })()
      `);
      if (!ok) return { ok: false, error: 'calendar arrow click made no progress' };
      await new Promise(r => setTimeout(r, 120));
    }
    return { ok: false, error: 'calendar walk did not converge after 400 arrow clicks' };
  };

  // Full day-cell selection: focus the field, type the date (which drives the
  // calendar to that month), walk the arrows if the field does not own the
  // grid, then click the exact day cell. Verified live for both endpoints.
  const pickDay = async (fieldIndex, dateStr) => {
    const [y, m, d] = dateStr.split('-').map(Number);
    const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const monthsLong = ['January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'];
    const wd = weekdays[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
    const ariaLabel = wd + ' ' + d + ' ' + monthsLong[m - 1] + ' ' + y;

    const focused = await evaluate(String.raw`
      (function() {
        var ins = [].slice.call(document.querySelectorAll('input[placeholder="YYYY-MM-DD"]'))
          .filter(function (i) { return i.offsetParent !== null; });
        var el = ins[${fieldIndex}];
        if (!el) return false;
        el.click();
        el.focus();
        return document.activeElement === el;
      })()
    `);
    if (!focused) return { ok: false, error: 'could not focus date input #' + fieldIndex };

    const written = await setDateInput(fieldIndex, dateStr);
    if (!written.ok) return written;
    await new Promise(r => setTimeout(r, 500));

    // Typing drives the calendar to the typed month. If it did not (e.g. the
    // field is not the calendar's owner), walk the arrows as a fallback.
    const shown = await shownMonth();
    if (!shown || shown.year !== y || shown.month !== m) {
      const walk = await walkToMonth(y, m);
      if (!walk.ok) return walk;
    }
    const hit = await clickDayCell(ariaLabel);
    if (!hit.ok) return hit;
    return { ok: true, aria: ariaLabel, written: written.value };
  };


  // Step 1 — ensure the panel is open.
  const ensurePanel = await evaluate(`
    (function() {
      var shell = document.querySelector('[class*="reportShell-" i]');
      if (shell && shell.offsetParent !== null) return { open: true };
      var opener = document.querySelector('button[aria-label="Open strategy report"], [aria-label="Open strategy report"]');
      if (!opener) return { open: false, error: 'panel closed and no "Open strategy report" button found' };
      var r = opener.getBoundingClientRect();
      return { open: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dpr: window.devicePixelRatio || 1 };
    })()
  `);
  if (!ensurePanel.open) {
    if (ensurePanel.error) return { success: false, error: ensurePanel.error };
    const c = await getClient();
    const ex = Math.round(ensurePanel.x * ensurePanel.dpr);
    const ey = Math.round(ensurePanel.y * ensurePanel.dpr);
    await c.Input.dispatchMouseEvent({ type: 'mousePressed', x: ex, y: ey, button: 'left', clickCount: 1 });
    await c.Input.dispatchMouseEvent({ type: 'mouseReleased', x: ex, y: ey, button: 'left' });
    await new Promise(r => setTimeout(r, 600));
  }

  // Step 2 — open the Testing-period menu (range button, real mouse event:
  // the button doubles as the panel-collapse control, .click() is unsafe).
  const rangeBtn = await evaluate(`
    (function() {
      var shell = document.querySelector('[class*="reportShell-" i]');
      if (!shell) return { ok: false, error: 'strategy-tester container not found — is the panel open?' };
      var btns = [].slice.call(shell.querySelectorAll('button, [role="button"]'));
      var rangeShape = /\\b(19|20)\\d{2}\\b[\\s\\S]{1,60}[—\\-–][\\s\\S]{1,60}\\b(19|20)\\d{2}\\b/;
      var presetShape = /(^|\\s)(last\\s+\\d+\\s+days|entire\\s+history)($|\\s)/i;
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].offsetParent === null) continue;
        var aria = btns[i].getAttribute('aria-label') || '';
        var txt = (btns[i].textContent || '').trim();
        if ((rangeShape.test(aria) || rangeShape.test(txt) || presetShape.test(' ' + txt + ' ') || /days|history/i.test(aria))) {
          var r = btns[i].getBoundingClientRect();
          return { ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dpr: window.devicePixelRatio || 1, text: txt };
        }
      }
      return { ok: false, error: 'date range button not found in strategy tester' };
    })()
  `);
  if (!rangeBtn.ok) return { success: false, error: rangeBtn.error };
  {
    const c = await getClient();
    const rx = Math.round(rangeBtn.x * rangeBtn.dpr);
    const ry = Math.round(rangeBtn.y * rangeBtn.dpr);
    await c.Input.dispatchMouseEvent({ type: 'mouseMoved', x: rx, y: ry });
    await c.Input.dispatchMouseEvent({ type: 'mousePressed', x: rx, y: ry, button: 'left', clickCount: 1 });
    await c.Input.dispatchMouseEvent({ type: 'mouseReleased', x: rx, y: ry, button: 'left' });
    await new Promise(r => setTimeout(r, 700));
  }

  // Step 3 — click "Custom date range" so the calendar modal mounts.
  const customItem = await evaluate(`
    (function() {
      var shell = document.querySelector('[class*="reportShell-" i]');
      var titles = document.querySelectorAll('[class*="title-" i]');
      for (var i = 0; i < titles.length; i++) {
        var el = titles[i];
        if (el.offsetParent === null) continue;
        if (shell && shell.contains(el)) continue; // panel-internal labels
        var tx = (el.innerText || el.textContent || '').trim();
        // Structure-based match (i18n-safe): the "Custom date range" menu
        // row is a [class*="middle-"] button carrying a [class*="title-"]
        // label; the English text is only a secondary signal.
        var row = el.closest('[class*="middle-" i]');
        if (row && /custom/i.test(tx)) {
          var r = row.getBoundingClientRect();
          return { ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dpr: window.devicePixelRatio || 1 };
        }
      }
      return { ok: false, error: '"Custom date range" menu item not found — is the Testing-period menu open?' };
    })()
  `);
  if (!customItem.ok) return { success: false, error: customItem.error };
  {
    const c = await getClient();
    const cx = Math.round(customItem.x * customItem.dpr);
    const cy = Math.round(customItem.y * customItem.dpr);
    await c.Input.dispatchMouseEvent({ type: 'mouseMoved', x: cx, y: cy });
    await c.Input.dispatchMouseEvent({ type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
    await c.Input.dispatchMouseEvent({ type: 'mouseReleased', x: cx, y: cy, button: 'left' });
  }

  // Step 4 — wait for the two YYYY-MM-DD inputs to mount.
  let inputsReady = false;
  for (let i = 0; i < 20; i++) {
    inputsReady = await evaluate(`
      (function() {
        var ins = document.querySelectorAll('input[placeholder="YYYY-MM-DD"]');
        var n = 0;
        for (var i = 0; i < ins.length; i++) if (ins[i].offsetParent !== null) n++;
        return n >= 2;
      })()
    `);
    if (inputsReady) break;
    await new Promise(r => setTimeout(r, 250));
  }
  if (!inputsReady) {
    return { success: false, error: 'calendar modal did not open (no YYYY-MM-DD inputs found after clicking "Custom date range")' };
  }

  // Step 5 — anchor the start at "Select first available date". Without this
  // the day cells stay disabled and Select never enables; with it the inputs
  // get seeded to the first available date and the day grid becomes clickable.
  const anchored = await evaluate(`
    (function() {
      var btns = [].slice.call(document.querySelectorAll('button, [role="button"]'));
      for (var i = 0; i < btns.length; i++) {
        var b = btns[i];
        if (b.offsetParent === null) continue;
        if (/first available/i.test(b.textContent || '')) { b.click(); return { ok: true }; }
      }
      return { ok: false, error: '"Select first available date" button not found' };
    })()
  `);
  if (!anchored.ok) return { success: false, error: anchored.error };
  await new Promise(r => setTimeout(r, 400));

  // Step 6 — pick the start day cell. Typing into the focused start field
  // drives the calendar to that month, then the exact day cell is clicked.
  const startPick = await pickDay(0, from);
  if (!startPick.ok) return { success: false, error: startPick.error, stage: 'pick-start-day' };
  // After the start day is picked the calendar jumps to the END month, so the
  // end pick must re-focus and re-read rather than trust the previous state.
  await new Promise(r => setTimeout(r, 400));
  const endPick = await pickDay(1, to);
  if (!endPick.ok) return { success: false, error: endPick.error, stage: 'pick-end-day' };
  await new Promise(r => setTimeout(r, 300));

  // Step 7 — Select is only enabled once a day cell has been clicked. Read the
  // submitted field values back: TradingView silently clamps an end date that
  // falls outside the available chart range (e.g. 2026-12-31 → 2026-11-27),
  // so the committed range must be reported from the DOM, not the request.
  const submitted = await evaluate(`
    (function() {
      var ins = [].slice.call(document.querySelectorAll('input[placeholder="YYYY-MM-DD"]'))
        .filter(function (i) { return i.offsetParent !== null; });
      var btns = [].slice.call(document.querySelectorAll('button, [role="button"]'));
      var select = null;
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].offsetParent === null) continue;
        if (/^(Select|S\u00e9lectionner|Selectionner|Appliquer|Apply|OK)$/i.test((btns[i].textContent || '').trim())) {
          select = btns[i];
          break;
        }
      }
      return { from: ins[0] ? ins[0].value : null, to: ins[1] ? ins[1].value : null,
        hasSelect: !!select, selected: !!(select && !(select.disabled || select.getAttribute('aria-disabled') === 'true')),
        selectText: select ? (select.textContent || '').trim() : null };
    })()
  `);
  if (!submitted.hasSelect) return { success: false, error: 'submit button not found in the calendar modal' };
  if (!submitted.selected) {
    return {
      success: false,
      error: 'Select button still disabled after day-cell clicks — the requested dates are outside the available chart range',
      stage: 'select-disabled',
      set_inputs: { from: submitted.from, to: submitted.to },
    };
  }
  // Snapshot BEFORE the Select click so the before/after comparison is real.
  const beforeEvidence = await readDeepStats({ _deps });

  // Step 8 — commit. Re-query the button (not the earlier read) so a
  // re-render between the check and the click cannot hit a detached node.
  const committed = await evaluate(`
    (function() {
      var btns = [].slice.call(document.querySelectorAll('button, [role="button"]'));
      for (var b = 0; b < btns.length; b++) {
        if (btns[b].offsetParent === null) continue;
        if (!/^(Select|S\\u00e9lectionner|Selectionner|Appliquer|Apply|OK)$/i.test((btns[b].textContent || '').trim())) continue;
        btns[b].click();
        return true;
      }
      return false;
    })()
  `);
  if (!committed) return { success: false, error: 'calendar modal closed before the Select button could be clicked' };

  // Step 9 — verify the stats actually moved. A deep re-run is async (16
  // years took ~20 s live), so poll the panel for the new range and
  // non-recomputing stats. beforeEvidence was captured above, before Select
  // was clicked, so `stats_moved` is a real before/after rather than two
  // post-commit reads.
  // Exit only when the header range BOTH matches the request AND the stats
  // have stopped moving (two consecutive identical reads). TradingView
  // updates the header label first and re-renders the stat cards a moment
  // later, so a range-only match returns stale values.
  const deadline = Date.now() + 90000;
  const fromDay = wantFrom.slice(0, wantFrom.lastIndexOf(', ')); // "Mar 1"
  let afterEvidence = null;
  let settledReads = 0;
  let prevKey = null;
  for (;;) {
    await new Promise(r => setTimeout(r, 2000));
    const snap = await readDeepStats({ wait: false, _deps });
    if (snap.success && !snap.recomputing) {
      afterEvidence = snap;
      const rangeText = String(snap.range || '').replace(/\s+/g, ' ');
      const key = JSON.stringify(snap.key_stats);
      if (key === prevKey) settledReads += 1; else settledReads = 0;
      prevKey = key;
      const rangeMatches = rangeText.includes(fromDay) || rangeText.includes(wantTo);
      // Settle only matters when the stats actually changed; if the request
      // reproduces the current range the values are already final.
      const differs = key !== JSON.stringify(beforeEvidence.key_stats || {});
      if (rangeMatches && (!differs || settledReads >= 1)) break;
    }
    if (Date.now() > deadline) break;
  }


  const statsMoved = beforeEvidence.success && afterEvidence.success &&
    JSON.stringify(beforeEvidence.key_stats) !== JSON.stringify(afterEvidence.key_stats);

  return {
    success: true,
    requested: { from, to },
    set_inputs: { from: submitted.from, to: submitted.to },
    submit_button: submitted.selectText,
    display_range: afterEvidence?.range || null,
    evidence: {
      before: beforeEvidence.success ? { total_pnl: beforeEvidence.key_stats?.['Total PnL'] ?? null, trade_count: beforeEvidence.trade_count, range: beforeEvidence.range } : null,
      after: afterEvidence?.success ? { total_pnl: afterEvidence.key_stats?.['Total PnL'] ?? null, trade_count: afterEvidence.trade_count, range: afterEvidence.range, mode: afterEvidence.mode } : null,
      stats_moved: statsMoved,
      note: statsMoved
        ? 'Stats demonstrably moved between the two reads — the range change took effect.'
        : 'Stats did not change between reads (the range may already have been set, or the re-run had not landed).',
    },
    note: afterEvidence?.success ? undefined : 'Range submitted but the panel was still recomputing at the poll deadline; re-run strategy_read_deep_stats to confirm.',
  };
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// R2-p — strategy_set_deep_bt_preset (the cheap path, verified live)
// ---------------------------------------------------------------------------

/**
 * Set the Deep Backtesting range from one of the Testing-period menu's named
 * presets. This is the CHEAP alternative to setDeepBacktestRange(): the
 * whole interaction is (open the panel → click the range button → click the
 * preset menu item), with no calendar, no month-walking (the date path can
 * need ~155 arrow clicks to cross years) and no day-cell click to enable a
 * submit button.
 *
 * WHY THE ITEM IS MATCHED BY STRUCTURE: the preset menu rows live in the
 * Testing-period popup portal (`[class*="contentDefaultAppearance" i]`)
 * whose visible text contains a "Testing period" heading — the only such
 * popup on the current build — and every row carries a title leaf inside a
 * `[class*="middle-"]` wrapper. A document-wide `[class*="title-" i]`
 * scrape matches 150+ elements (every indicator input title), so the scrape
 * is scoped to that popup container and each preset is matched to its row
 * by the row's visible LABEL (English menu strings; a non-English client or
 * a renamed menu string fails loudly instead of clicking a positional
 * guess).
 *
 * WHY THE CLICK IS A REAL CDP MOUSE EVENT: a bare `.click()` on the range
 * button can collapse the Strategy Tester panel (the button doubles as the
 * panel-collapse control in some states), and in other states the control
 * disappears entirely — so the panel is (re)opened through
 * `button[aria-label="Open strategy report"]` first and every interaction
 * goes through Input.dispatchMouseEvent coordinates.
 *
 * WHY SUCCESS IS CONFIRMED BY READING THE RANGE BACK: the panel recomputes
 * after a preset click (a deep re-run over 16 years took ~20 s live), so the
 * click alone proves nothing. The result therefore carries the before/after
 * header range and the observed stats, and only claims success when the
 * header actually shows the preset's range.
 *
 * @param {object} opts
 * @param {string} opts.preset one of the five values in DEEP_BT_PRESETS
 *   (`last_7_days`, `last_30_days`, `last_90_days`, `last_365_days`,
 *   `entire_history`)
 * @param {object} [opts._deps] test injection for evaluate/getClient
 * @param {number} [opts.poll_ms] confirmation poll interval in ms (default 2000)
 * @param {number} [opts.confirm_timeout_ms] confirmation poll deadline in ms (default 90000)
 */
export async function setDeepBacktestPreset({ preset, poll_ms, confirm_timeout_ms, _deps } = {}) {
  const { evaluate, getClient } = _resolve(_deps);
  const spec = DEEP_BT_PRESETS[String(preset || '')];
  const pollInterval = Math.max(50, Number(poll_ms) || 2000);
  const confirmTimeout = Number(confirm_timeout_ms) || 90000;
  if (!spec) {
    throw new Error(
      `preset must be one of ${Object.keys(DEEP_BT_PRESETS).join(', ')} (got ${JSON.stringify(preset)}). ` +
      'For an arbitrary date range use strategy_set_deep_bt_range.'
    );
  }

  const clickAt = async (box) => {
    const client = await getClient();
    const x = Math.round((box.x || 0) * (box.dpr || 1));
    const y = Math.round((box.y || 0) * (box.dpr || 1));
    await client.Input.dispatchMouseEvent({ type: 'mouseMoved', x, y });
    await client.Input.dispatchMouseEvent({ type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await client.Input.dispatchMouseEvent({ type: 'mouseReleased', x, y, button: 'left' });
  };

  // Step 0 — the range the panel shows BEFORE anything is touched. This is
  // the baseline for "did it actually change": the recompute proof compares
  // against it, so it is read first and never assumed.
  const before = await readDeepStats({ wait: false, _deps });

  // Step 1 — ensure the panel is open. When the shell is absent the tester is
  // closed and its controls are not in the DOM at all, so the opener is
  // clicked first (real mouse event, not .click()).
  const ensurePanel = await evaluate(`
    (function() {
      var shell = document.querySelector('[class*="reportShell-" i]');
      if (shell && shell.offsetParent !== null) return { open: true };
      var opener = document.querySelector('button[aria-label="Open strategy report"], [aria-label="Open strategy report"]');
      if (!opener) return { open: false, error: 'panel closed and no "Open strategy report" button found' };
      var r = opener.getBoundingClientRect();
      return { open: false, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dpr: window.devicePixelRatio || 1 };
    })()
  `);
  if (!ensurePanel.open) {
    if (ensurePanel.error) return { success: false, error: ensurePanel.error, preset, source: 'dom' };
    await clickAt(ensurePanel);
    await new Promise(r => setTimeout(r, 600));
  }

  // Step 2 — open the Testing-period menu by clicking the header range
  // button. A real mouse event: the button doubles as the panel-collapse
  // control, so a stray .click() can close the panel we just opened.
  const rangeBtn = await evaluate(`
    (function() {
      var shell = document.querySelector('[class*="reportShell-" i]');
      if (!shell) return { ok: false, error: 'strategy-tester container not found — is the panel open?' };
      var btns = [].slice.call(shell.querySelectorAll('button, [role="button"]'));
      var rangeShape = /\\b(19|20)\\d{2}\\b[\\s\\S]{1,60}[—\\-–][\\s\\S]{1,60}\\b(19|20)\\d{2}\\b/;
      var presetShape = /(^|\\s)(last\\s+\\d+\\s+days|entire\\s+history)($|\\s)/i;
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].offsetParent === null) continue;
        var aria = btns[i].getAttribute('aria-label') || '';
        var txt = (btns[i].textContent || '').trim();
        if (rangeShape.test(aria) || rangeShape.test(txt) || presetShape.test(' ' + txt + ' ') || /days|history/i.test(aria)) {
          var r = btns[i].getBoundingClientRect();
          return { ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dpr: window.devicePixelRatio || 1, text: txt };
        }
      }
      return { ok: false, error: 'date range button not found in strategy tester' };
    })()
  `);
  if (!rangeBtn.ok) return { success: false, error: rangeBtn.error, preset, stage: 'range-button', source: 'dom' };
  await clickAt(rangeBtn);
  await new Promise(r => setTimeout(r, 700));

  // Step 3 — snapshot the menu's items, SCOPED to the Testing-period popup
  // portal. The popup is the only visible
  // `[class*="contentDefaultAppearance"]` container whose text carries a
  // "Testing period" heading; its rows are `[class*="middle-"]` wrappers
  // with a title leaf. A document-wide title scrape would match every
  // indicator-input title in the chart (150+ elements live), so positional
  // clicks are impossible here: each row is labelled and the caller matches
  // the requested preset by that label, failing loudly when it is absent.
  const menu = await evaluate(`
    (function() {
      function __scanPopup() {
        var cands = [].slice.call(document.querySelectorAll('[class*="contentDefaultAppearance" i]'));
        var popup = null;
        for (var i = 0; i < cands.length; i++) {
          if (cands[i].offsetParent === null) continue;
          if (/testing\\s+period/i.test(cands[i].innerText || '')) { popup = cands[i]; break; }
        }
        if (!popup) return null;
        var rows = [].slice.call(popup.querySelectorAll('[class*="middle-"]'));
        var out = [];
        for (var o = 0; o < rows.length; o++) {
          var row = rows[o];
          if (row.offsetParent === null) continue;
          var leaf = row.querySelector('[class*="title-"]');
          var label = ((leaf || row).innerText || '').replace(/[\\u00a0\\u202f]/g, ' ').replace(/\\s+/g, ' ').trim();
          if (!label) continue;
          var rb = row.getBoundingClientRect();
          if (rb.width < 1 || rb.height < 1) continue;
          out.push({ label: label, x: Math.round(rb.x + rb.width / 2), y: Math.round(rb.y + rb.height / 2), dpr: window.devicePixelRatio || 1 });
        }
        return out;
      }
      var items = __scanPopup();
      // The range button is a TOGGLE: when the menu was already open (an
      // earlier run, or the caller pre-opened it) this click CLOSES it, so
      // re-open once and rescan rather than reporting a missing popup.
      if (!items) {
        var shell = document.querySelector('[class*="reportShell-" i]');
        var btns = shell ? [].slice.call(shell.querySelectorAll('button, [role="button"]')) : [];
        var rangeShape = /\\b(19|20)\\d{2}\\b[\\s\\S]{1,60}[—\\-–][\\s\\S]{1,60}\\b(19|20)\\d{2}\\b/;
        var presetShape = /(^|\\s)(last\\s+\\d+\\s+days|entire\\s+history)($|\\s)/i;
        for (var b = 0; b < btns.length; b++) {
          if (btns[b].offsetParent === null) continue;
          var aria = btns[b].getAttribute('aria-label') || '';
          var txt = (btns[b].textContent || '').trim();
          if (rangeShape.test(aria) || rangeShape.test(txt) || presetShape.test(' ' + txt + ' ') || /days|history/i.test(aria)) {
            var r = btns[b].getBoundingClientRect();
            return { reopen: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), dpr: window.devicePixelRatio || 1 };
          }
        }
        return { items: [], count: 0, popup_found: false };
      }
      return { items: items, count: items.length, popup_found: true };
    })()
  `);
  if (menu && menu.reopen) {
    // Our toggle-click closed an already-open menu: click again to reopen.
    await clickAt(menu);
    await new Promise(r => setTimeout(r, 700));
    const retry = await evaluate(`
      (function() {
        var cands = [].slice.call(document.querySelectorAll('[class*="contentDefaultAppearance" i]'));
        for (var i = 0; i < cands.length; i++) {
          if (cands[i].offsetParent === null) continue;
          if (!/testing\\s+period/i.test(cands[i].innerText || '')) continue;
          var rows = [].slice.call(cands[i].querySelectorAll('[class*="middle-"]'));
          var out = [];
          for (var o = 0; o < rows.length; o++) {
            var row = rows[o];
            if (row.offsetParent === null) continue;
            var leaf = row.querySelector('[class*="title-"]');
            var label = ((leaf || row).innerText || '').replace(/[\\u00a0\\u202f]/g, ' ').replace(/\\s+/g, ' ').trim();
            if (!label) continue;
            var rb = row.getBoundingClientRect();
            if (rb.width < 1 || rb.height < 1) continue;
            out.push({ label: label, x: Math.round(rb.x + rb.width / 2), y: Math.round(rb.y + rb.height / 2), dpr: window.devicePixelRatio || 1 });
          }
          return { items: out, count: out.length, popup_found: true };
        }
        return { items: [], count: 0, popup_found: false };
      })()
    `);
    if (retry && retry.items && retry.items.length > 0) {
      Object.assign(menu, retry);
    }
  }
  if (!menu || !menu.items || menu.items.length === 0) {
    return {
      success: false,
      error: menu && menu.popup_found === false
        ? 'Testing-period popup container not found after clicking the range button'
        : 'Testing-period menu did not open — no preset menu items found after clicking the range button',
      preset,
      stage: menu && menu.popup_found === false ? 'menu-popup' : 'menu-items',
      source: 'dom',
    };
  }
  // Match the preset to its row by LABEL, never by position: a document-wide
  // or re-ordered menu must not silently click a neighbouring row. An exact
  // (case-insensitive) label match is required; among duplicates the first
  // row wins, and zero matches is an explicit error.
  const wantLabel = spec.label.toLowerCase();
  const normLabel = (s) => String(s || '').replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  const matches = [];
  menu.items.forEach((item, idx) => {
    if (normLabel(item.label) === wantLabel) matches.push({ item, index: idx });
  });
  if (matches.length === 0) {
    return {
      success: false,
      error: `Testing-period menu has no row labeled "${spec.verify}" — presets are matched by label, not position, so nothing was clicked`,
      preset,
      stage: 'menu-label',
      menu_items: menu.items.map(i => i.label),
      source: 'dom',
    };
  }
  const target = matches[0].item;

  // Step 4 — click the preset row with a real mouse event.
  await clickAt(target);
  // A deep re-run is asynchronous: TradingView updates the header range first
  // and re-renders the stat cards a moment later (a 16-year run took ~20 s
  // live), so the confirmation below polls rather than assuming.
  const norm = (v) => String(v || '').replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ').trim();
  // The read-back proof that the click took: the header range label now shows
  // the preset. The days presets display their literal name ("Last 90 days");
  // "Entire history" instead displays concrete dates, so for it a confirmed
  // CHANGE to a concrete year-range is the proof. In both cases the stats
  // must STOP moving first (two identical reads) — a settled stat card that
  // still shows the pre-click range is not a confirmation.
  const rangeConfirmed = (rangeValue) => {
    const rangeText = norm(rangeValue);
    if (rangeText.toLowerCase().includes(spec.verify.toLowerCase())) return true;
    if (spec.allowConcrete) {
      const concrete = /\b(19|20)\d{2}\b[\s\S]{0,60}[—\u2013-][\s\S]{0,60}\b(19|20)\d{2}\b/.test(rangeText);
      const changed = before.success ? rangeText !== norm(before.range) : true;
      return concrete && changed;
    }
    return false;
  };

  const deadline = Date.now() + confirmTimeout;
  let after = null;
  let settledReads = 0;
  let prevKey = null;
  for (;;) {
    await new Promise(r => setTimeout(r, pollInterval));
    const snap = await readDeepStats({ wait: false, _deps });
    if (snap.success && !snap.recomputing) {
      after = snap;
      const key = JSON.stringify(snap.key_stats);
      if (key === prevKey) settledReads += 1; else settledReads = 0;
      prevKey = key;
      const confirmed = rangeConfirmed(snap.range);
      // A confirmed range that still shows NEW stats settles on two
      // identical reads; a range that reproduces what was already active
      // (a no-op re-select) is confirmed on the first settled read.
      const differs = key !== JSON.stringify(before.key_stats || {});
      if (confirmed && (!differs || settledReads >= 1)) break;
    }
    if (Date.now() > deadline) break;
  }

  const rangeMatches = after?.success === true && rangeConfirmed(after.range);
  const statsMoved = before.success && after?.success === true &&
    JSON.stringify(before.key_stats) !== JSON.stringify(after.key_stats);

  // Success is claimed only from what the panel reports back. A click whose
  // header never shows the preset is a failure, not a success — the panel may
  // have stayed on the old range, or the re-run may still be running at the
  // poll deadline.
  if (!after || after.success !== true) {
    return {
      success: false,
      error: 'preset was clicked but the Strategy Tester panel did not report a stable state at the poll deadline',
      preset,
      stage: 'confirm',
      menu_item: { label: target.label },
      before_range: before.success ? before.range : null,
      source: 'dom',
      note: 'The deep run may still be recomputing; poll strategy_read_deep_stats to confirm.',
    };
  }
  if (!rangeMatches) {
    return {
      success: false,
      error: `preset "${preset}" was clicked but the panel header still shows ${JSON.stringify(after.range)} instead of a ${spec.verify} range`,
      preset,
      stage: 'confirm-range',
      menu_item: { label: target.label },
      before_range: before.success ? before.range : null,
      display_range: after.range,
      source: 'dom',
    };
  }

  return {
    success: true,
    preset,
    menu_item: { label: target.label },
    display_range: after.range,
    mode: after.mode,
    evidence: {
      before: before.success
        ? { range: before.range, total_pnl: before.key_stats?.['Total PnL'] ?? null, trade_count: before.trade_count ?? null, mode: before.mode }
        : null,
      after: {
        range: after.range,
        total_pnl: after.key_stats?.['Total PnL'] ?? null,
        trade_count: after.trade_count ?? null,
        mode: after.mode,
      },
      stats_moved: statsMoved,
      note: statsMoved
        ? 'Stats demonstrably moved between the two reads — the preset range took effect.'
        : 'Stats did not change between reads (the requested range may already have been active).',
    },
    source: 'dom',
  };
}

// ---------------------------------------------------------------------------
// R1 — strategy_read_deep_stats
// ---------------------------------------------------------------------------

/**
 * Header context: range button text, DEEP badge, capital, detalization,
 * script execution. Every field is a DOM text read, so it reflects whatever
 * mode the panel is currently showing.
 */
const READ_HEADER_SRC = `
  ${FIND_PANEL_SRC}
  function __readHeader(shell) {
    var out = { range: null, capital: null, detalization: null, script_execution: null, deep: false };
    if (!shell) return out;
    var text = (shell.innerText || '');
    out.deep = /(^|\\s)DEEP(\\s|$)/.test(text);
    var btns = shell.querySelectorAll('button, [role="button"]');
    var rangeShape = /\\b(19|20)\\d{2}\\b[\\s\\S]{1,60}[—\\-–][\\s\\S]{1,60}\\b(19|20)\\d{2}\\b/;
    var historyShape = /(last\\s+\\d+\\s+days|entire\\s+history|history)/i;
    for (var i = 0; i < btns.length; i++) {
      var b = btns[i];
      if (b.offsetParent === null) continue;
      var aria = (b.getAttribute('aria-label') || '').trim();
      var txt = (b.textContent || '').trim();
      if (!out.range && aria && (rangeShape.test(aria) || historyShape.test(aria))) {
        out.range = aria;
      }
      if (!out.capital && /\\d/.test(aria) && /[KkMm]$/.test(aria.replace(/\\s/g, '').slice(-1)) ) out.capital = aria;
    }
    // Detalization / script execution: label buttons whose aria-label names them.
    for (var j = 0; j < btns.length; j++) {
      var a2 = (btns[j].getAttribute('aria-label') || '').trim();
      if (/detalization/i.test(a2)) out.detalization = (btns[j].textContent || '').trim() || a2;
      if (/script execution/i.test(a2)) out.script_execution = (btns[j].textContent || '').trim() || a2;
    }
    return out;
  }
`;

/**
 * Read the Strategy Tester panel's key stats, performance-analysis cards and
 * trade-count cards straight off the DOM, tagged with the mode (deep /
 * standard) that produced them.
 *
 * Guards:
 *  - panel missing → success:false with the panel-open hint.
 *  - mid-recompute: key-stat cards briefly read `undefined` while a deep run
 *    re-runs (verified live after a range/timeframe change). Rather than
 *    returning garbage, `undefined_count` > 0 sets `recomputing: true` and
 *    `success:false` — the caller retries. Polling is done in JS by the
 *    caller (or via `wait`), because the recompute is TradingView-side.
 *  - a partially-rendering refresh is caught the same way: any card with a
 *    label but no value means the row is mid-refresh.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.wait=false] Poll until the panel holds real values
 *   (no `undefined` cards, no empty rows) or `wait_timeout_ms` elapses.
 * @param {number}  [opts.wait_timeout_ms=45000]
 * @param {number}  [opts.wait_interval_ms=1500]
 * @param {object}  [opts._deps] Test injection for `evaluate`.
 */
export async function readDeepStats({ wait = false, wait_timeout_ms = 45000, wait_interval_ms = 1500, _deps } = {}) {
  const { evaluate, getClient } = _resolve(_deps);
  const deadline = Date.now() + (Number(wait_timeout_ms) || 45000);
  const interval = Math.max(300, Number(wait_interval_ms) || 1500);

  // The stat cards live on the panel's summary tab; the trade-list tab
  // (left selected by strategy_get_deep_trades) does not render them at all,
  // so a read there returns zero cards rather than "zero stats". Switch back
  // to the summary tab (icon-tab index 0) with a real mouse event before
  // scraping, the same way getDeepTrades selects the trade list.
  {
    const tabInfo = await evaluate(`
      (function() {
        try {
          var shell = document.querySelector('[class*="reportShell-" i]');
          if (!shell) return { ok: false, error: 'panel_not_open' };
          var tabs = [].slice.call(shell.querySelectorAll('[role="tab"]'));
          var iconTabs = tabs.filter(function (b) {
            var r = b.getBoundingClientRect();
            return r.height > 0 && r.height < 60 && r.width < 60 && b.offsetParent !== null;
          });
          if (iconTabs.length < 2) return { ok: false, error: 'stat cards tab not found' };
          var r2 = iconTabs[0].getBoundingClientRect();
          return { ok: true, x: Math.round(r2.x + r2.width / 2), y: Math.round(r2.y + r2.height / 2), dpr: window.devicePixelRatio || 1 };
        } catch (e) {
          return { ok: false, error: 'page-side: ' + String(e && e.message || e) };
        }
      })()
    `);
    if (tabInfo.ok === true) {
      try {
        const client = await getClient();
        const tx = Math.round(tabInfo.x * (tabInfo.dpr || 1));
        const ty = Math.round(tabInfo.y * (tabInfo.dpr || 1));
        await client.Input.dispatchMouseEvent({ type: 'mouseMoved', x: tx, y: ty });
        await client.Input.dispatchMouseEvent({ type: 'mousePressed', x: tx, y: ty, button: 'left', buttons: 1, clickCount: 1 });
        await client.Input.dispatchMouseEvent({ type: 'mouseReleased', x: tx, y: ty, button: 'left' });
        await new Promise(r => setTimeout(r, 700));
      } catch {
        // A read tool must not fail because a tab switch could not be sent;
        // whatever tab is visible is scraped and reported as-is below.
      }
    }
  }

  // One evaluate gathers: header context, card pairs, and the panel text
  // (for the mode + the summary/trade-count lines).
  const scratch = async () => evaluate(`
    (function() {
      try {
        ${READ_HEADER_SRC}
        ${CLEAN_SRC}
        ${PANEL_TEXT_SRC}
        ${READ_CARDS_SRC}
        var shell = __findPanel();
        if (!shell) return { ok: false, error: 'panel_not_open' };
        var header = __readHeader(shell);
        var cards = __readCards(shell);
        var text = __panelText(shell);

        // The DEEP badge and the range are read from the live text so the
        // mode tag can never disagree with what the caller sees on screen.
        var deep = header.deep || /(^|\\s)DEEP(\\s|$)/.test(text);

        // The 12 headline Key stats the brief names, plus the summary
        // counters scraped from the panel text.
        var HEADLINE = ['Total PnL','Net profit','Max drawdown','Profitable trades','Profit factor',
          'Strategy return','Buy and hold return','Strategy outperformance','Correlation',
          'Longest winning streak','Longest losing streak','Average winning streak','Average losing streak'];

        var undefinedCount = 0, emptyCount = 0;
        var keyStats = {}, analysis = {};
        var tradeCount = null;
        for (i = 0; i < cards.length; i++) {
          var lab = cards[i].label, val = cards[i].value;
          var isHeadline = false;
          for (var k = 0; k < HEADLINE.length; k++) {
            if (lab === HEADLINE[k]) { isHeadline = true; break; }
          }
          if (isHeadline) keyStats[lab] = val;
          else if (val !== null) analysis[lab] = val;  // section headings have no value
          if (val !== null) {
            if (/undefined/i.test(String(val))) undefinedCount++;
          } else if (isHeadline) {
            emptyCount++;  // a real stat card lost its value mid-refresh
          }
          // "Profitable trades 37.30% 662/1775" carries the trade count.
          if (lab === 'Profitable trades' && val) {
            var mm = String(val).match(/([0-9][0-9,]*)\\s*\\/\\s*([0-9][0-9,]*)/);
            if (mm) tradeCount = mm[2];
          }
        }

        // Total-trade count: the trade-list tab footer states it outright.
        if (!tradeCount) {
          var mrow = text.match(/([0-9][0-9,]{2,})\\s*(?:trades)?\\s*$/m);
          if (mrow) tradeCount = mrow[1];
        }

        return {
          ok: true,
          deep: deep,
          mode: deep ? 'deep' : 'standard',
          range: header.range,
          capital: header.capital,
          detalization: header.detalization,
          script_execution: header.script_execution,
          key_stats: keyStats,
          analysis_cards: analysis,
          trade_count: tradeCount,
          card_count: cards.length,
          cards_without_value: emptyCount,
          cards_with_undefined: undefinedCount,
          recomputing: undefinedCount > 0 || emptyCount > 0,
          source: 'dom',
        };
      } catch (e) {
        return { ok: false, error: 'page-side: ' + String(e && e.message || e) };
      }
    })()
  `);

  let result = await scratch();
  if (!result || result.ok !== true) {
    const err = result?.error === 'panel_not_open'
      ? 'Strategy Tester panel not open — open it (ui_open_panel panel:"strategy-tester" / button[aria-label="Open strategy report"]) and load a strategy on the chart.'
      : (result?.error || 'Strategy Tester panel did not respond');
    return { success: false, error: err, source: 'dom' };
  }

  if (wait) {
    while (result.recomputing && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, interval));
      result = await scratch();
      if (!result || result.ok !== true) break;
    }
    if (result.recomputing) {
      return {
        success: false,
        error: 'Strategy Tester is recomputing (key-stat cards are mid-refresh) — retry shortly.',
        recomputing: true,
        mode: result.mode,
        range: result.range,
        source: 'dom',
      };
    }
  }

  return {
    success: true,
    ...result,
    // Never surface a literal 'undefined' as a value: the scrape already
    // dropped those, and anything still carrying it is flagged above.
  };
}

// ---------------------------------------------------------------------------
// R6 — strategy_get_equity_summary (legend numbers only — NOT the curve)
// ---------------------------------------------------------------------------

/**
 * The equity chart is canvas-rendered, so the LEGEND is the only plain-text
 * surface: Cumulative P&L, Buy & hold, Margin calls. The point series is
 * recovered by getDeepEquityCurve() from the report hook the canvas is drawn
 * from; this tool is the quick legend read. Note the legend shows the value
 * under the current cursor, so it is a spot read, not a time-stamped curve.
 */
export async function getEquitySummary({ _deps } = {}) {
  const { evaluate } = _resolve(_deps);
  const result = await evaluate(`
    (function() {
      try {
        ${CLEAN_SRC}
        var shell = document.querySelector('[class*="reportShell-" i]');
        if (!shell) return { ok: false, error: 'panel_not_open' };
        var text = (shell.innerText || '');
        var deep = /(^|\\s)DEEP(\\s|$)/.test(text);

        // The equity chart is canvas-rendered: no data-bearing SVG paths, no
        // _reportData.equity/curve, no LightweightCharts. The only DOM text is
        // the chart legend. Each legend row is [class*="legendRow-"]: the
        // label is the row's [class*="title-"] leaf and the value is the
        // row's next text-bearing content after that label. "Margin calls"
        // carries no value when there are zero.
        var out = { cumulative_pnl: null, buy_and_hold: null, margin_calls: null };
        var rows = shell.querySelectorAll('[class*="legendRow-" i]');
        for (var r = 0; r < rows.length; r++) {
          var row = rows[r];
          if (row.offsetParent === null) continue;
          var labelEl = row.querySelector('[class*="title-" i]');
          var L = __clean(labelEl ? labelEl.textContent : null);
          if (!L || L.length > 40) continue;
          L = L.replace(/:$/, '');
          var key = null;
          if (L === 'Cumulative PnL' || L === 'Cumulative P&L' || L === 'Cumulative profit') key = 'cumulative_pnl';
          else if (L === 'Buy and hold' || L === 'Buy & hold' || L === 'Buy-and-hold') key = 'buy_and_hold';
          else if (L === 'Margin calls') key = 'margin_calls';
          if (!key) continue;
          // Value: walk the label's siblings for the first value-bearing node.
          var val = null;
          var node = labelEl ? labelEl.nextSibling : null;
          for (var d = 0; d < 6 && node; d++) {
            var t2 = __clean(node.textContent);
            if (t2 && t2 !== L) { val = t2; break; }
            node = node.nextSibling;
          }
          if (val === null) {
            // No sibling value: derive from the row text after the label.
            var rowText = __clean(row.innerText) || '';
            var after = rowText.slice(L.length).replace(/^[\\s|]+/, '').trim();
            val = (after === '' || after === L) ? null : after;
          }
          out[key] = val;
        }

        return { ok: true, deep: deep, mode: deep ? 'deep' : 'standard', legend: out, source: 'dom' };
      } catch (e) {
        return { ok: false, error: 'page-side: ' + String(e && e.message || e) };
      }
    })()
  `);
  if (!result || result.ok !== true) {
    const err = result?.error === 'panel_not_open'
      ? 'Strategy Tester panel not open — open it before reading the equity legend.'
      : (result?.error || 'equity legend did not respond');
    return {
      success: false,
      error: err,
      note: 'The equity point series is canvas-rendered; this tool returns only the legend numbers (Cumulative P&L / Buy & hold / Margin calls). For the full curve, use strategy_get_deep_equity_curve.',
      source: 'dom',
    };
  }
  return {
    success: true,
    ...result,
    note: 'Legend values only — a spot read at the cursor, not a time-stamped curve. For the full equity point series use strategy_get_deep_equity_curve.',
  };
}

// ---------------------------------------------------------------------------
// R5 — strategy_get_deep_equity_curve (the point series, not just the legend)
// ---------------------------------------------------------------------------

/**
 * Read the Performance-tab equity curve POINT SERIES for the Premium deep
 * backtest. getEquitySummary() above only recovers the chart LEGEND numbers
 * (cumulative P&L / buy & hold / margin calls) because the curve itself is
 * canvas-rendered with no data-bearing SVG and no `window.LightweightCharts`.
 *
 * The point series IS reachable, though: the panel is a React app, and the
 * backtest report object the canvas is drawn from lives in a React hook
 * (useState/useSyncExternalStore) state on a fiber inside the panel's fiber
 * tree. Walking DOWN from the shell's first `__reactFiber$` (child + sibling,
 * bounded) finds the hook whose state owns a `cumulativePnl` array — the
 * same data the canvas renders, including each point's high/low excursion
 * and the per-trade buy-&-hold series. This is a pure `evaluate()` read:
 * no canvas pixel decoding, no hover scrape, and no input events to the
 * panel.
 *
 * VERIFIED LIVE (TradingView Desktop 3.5.1, DEEP range Jan 2015 – Jun 2016):
 *   cumulativePnl[284] points, first .v.v = 0, last .v.v = -6886.19, and the
 *   last value equals performance.all.netProfit (-6886.19) and the DOM Total
 *   PnL card to the cent. Computed peak drawdown from the series (9963.07)
 *   equals performance.maxDrawdown. So the series reconciles exactly with
 *   the deep-run stats, confirming it is the curve and not a stale cache.
 *
 * HONESTY CONTRACT (the brief's requirement): if the report hook cannot be
 * located (a build where the equity data is not in a React hook state, or
 * the panel has not finished loading it), this tool does NOT fall back to
 * pixel-scraping or invent points. It returns the DOM legend values instead
 * with `curve_available: false`, `legend` populated, and an explicit `note`
 * stating the point series is unavailable — a caller can never mistake a
 * summary for a curve. Truncation of a found curve is likewise surfaced via
 * `equity_total_points` / `equity_truncated` rather than dropped silently.
 */
export async function getDeepEquityCurve({ max_points = 500, _deps } = {}) {
  const { evaluate } = _resolve(_deps);
  const cap = Math.max(1, Math.min(5000, Number(max_points) || 500));
  const capStr = String(cap);

  const result = await evaluate(`
    (function() {
      try {
        ${FIND_PANEL_SRC}
        ${CLEAN_SRC}
        ${PANEL_TEXT_SRC}
        var shell = __findPanel();
        if (!shell) return { ok: false, error: 'panel_not_open' };
        var text = __panelText(shell);
        var deep = /(^|\\s)DEEP(\\s|$)/.test(text);
        var CAP = ${capStr};

        // Locate the React fiber root for the shell: climb the element chain
        // for the first __reactFiber$ key (React attaches it to the host
        // node, not the shell div itself).
        // marker:strategy-report-hook-scan
        var fiberStart = null;
        var el = shell;
        while (el) {
          var ks = Object.keys(el);
          for (var i = 0; i < ks.length; i++) {
            if (ks[i].indexOf('__reactFiber$') === 0) { fiberStart = el[ks[i]]; break; }
          }
          if (fiberStart) break;
          el = el.parentElement;
        }

        // Descend the fiber subtree (child + sibling, bounded) to find the
        // hook whose state is the backtest report object (owns cumulativePnl).
        var MAX_FIBERS = 10000, MAX_HOOKS = 40;
        var found = null;
        if (fiberStart) {
          var queue = [fiberStart];
          var visited = new Set();
          while (queue.length && visited.size < MAX_FIBERS) {
            var f = queue.pop();
            if (!f || visited.has(f)) continue;
            visited.add(f);
            var h = f.memoizedState;
            for (var d = 0; h && d < MAX_HOOKS; d++) {
              var v = h.memoizedState;
              if (v && typeof v === 'object' && !Array.isArray(v) &&
                  Object.prototype.hasOwnProperty.call(v, 'cumulativePnl')) { found = v; break; }
              h = h.next;
            }
            if (found) break;
            if (f.child) queue.push(f.child);
            if (f.sibling) queue.push(f.sibling);
          }
        }

        if (!found) {
          // No report hook in this build / state. Degrade to the DOM legend
          // (the only readable numbers) and say the curve is unavailable.
          var legend = {};
          var rows = shell.querySelectorAll('[class*="legendRow-" i]');
          for (var r = 0; r < rows.length; r++) {
            var title = rows[r].querySelector('[class*="title-" i]');
            if (!title) continue;
            var L = __clean((title.textContent || '').trim());
            if (!L) continue;
            var val = rows[r].querySelector('[class*="value-" i], [class*="legendValue-" i]');
            var key = (L === 'Cumulative PnL') ? 'cumulative_pnl'
              : (L === 'Buy and hold') ? 'buy_and_hold'
              : (L === 'Margin calls') ? 'margin_calls' : null;
            if (key) legend[key] = __clean(val ? val.textContent : null);
          }
          return { ok: true, curve_available: false, mode: deep ? 'deep' : 'standard', legend: legend, source: 'dom_legend' };
        }

        // Normalise the report payload into a time-stamped point series.
        var iso = function(ms) { return new Date(ms).toISOString().slice(0, 10); };
        var cp = found.cumulativePnl;
        var points = [];
        for (var p = 0; p < cp.length && p < CAP; p++) {
          points.push({ time_ms: cp[p].v.t, value: cp[p].v.v, high: cp[p].h.v, low: cp[p].l.v });
        }
        var net = (found.performance && found.performance.all) ? found.performance.all.netProfit : null;
        var bhReturn = (found.performance && found.performance.all) ? found.performance.all.buyHoldReturn : null;
        var dr = found.settings && found.settings.dateRange;
        return {
          ok: true,
          curve_available: true,
          mode: deep ? 'deep' : 'standard',
          currency: found.currency || null,
          range: (dr && dr.backtest) ? { from: iso(dr.backtest.from), to: iso(dr.backtest.to) } : null,
          net_profit: net,
          buy_and_hold_return: bhReturn,
          equity: points,
          equity_total_points: cp.length,
          equity_truncated: cp.length > CAP,
          equity_first_ms: cp[0].v.t,
          equity_last_ms: cp[cp.length - 1].v.t,
          equity_last_value: cp[cp.length - 1].v.v,
          source: 'report_hook'
        };
      } catch (e) {
        return { ok: false, error: 'page-side: ' + String(e && e.message || e) };
      }
    })()
  `);

  if (!result || result.ok !== true) {
    const err = result?.error === 'panel_not_open'
      ? 'Strategy Tester panel not open — open it before reading the equity curve.'
      : (result?.error || 'equity curve read did not respond');
    return { success: false, error: err, source: 'report_hook' };
  }

  if (result.curve_available === false) {
    return {
      success: true,
      curve_available: false,
      mode: result.mode,
      legend: result.legend || {},
      source: result.source || 'dom_legend',
      note: 'The equity curve point series was not found in this build, so no point data is returned. Only the DOM legend numbers above are available; they are hover-dependent (the legend shows the value under the cursor) and are NOT a time-stamped curve. Do not treat them as one.',
    };
  }

  return {
    success: true,
    curve_available: true,
    mode: result.mode,
    currency: result.currency,
    range: result.range,
    net_profit: result.net_profit,
    buy_and_hold_return: result.buy_and_hold_return,
    equity: result.equity || [],
    equity_total_points: result.equity_total_points,
    equity_truncated: !!result.equity_truncated,
    equity_first_ms: result.equity_first_ms,
    // First/last of the SERIES (may exceed the returned window when
    // truncated) — callers must not read these as array[0] / array[end].
    equity_last_ms: result.equity_last_ms,
    equity_last_value: result.equity_last_value,
    equity_returned_points: result.equity.length,
    source: result.source || 'report_hook',
    note: result.equity_truncated
      ? `Equity curve TRUNCATED to ${result.equity.length} of ${result.equity_total_points} points — this is a leading window, not the full curve, so its final point is NOT the final equity. equity_last_ms / equity_last_value are the full series' end (the deep-run total) and are returned unclipped; equity_returned_points / equity_total_points give the window. Re-run with a larger max_points for the full series.`
      : 'Full equity curve point series from the deep backtest report; `equity[*].value` is cumulative P&L at that bar, `high`/`low` are the bar P&L excursion. Last value reconciles with the deep-run Total PnL.',
  };
}

// ---------------------------------------------------------------------------
// R3 — strategy_get_deep_trades (virtualised per-trade table, scroll/collect)
// ---------------------------------------------------------------------------

/**
 * Read the per-trade table on the Strategy Tester's "List of trades" tab.
 *
 * The table is VIRTUALISED: only ~12 of N rows are in the DOM at a time, and
 * the rendered window FOLLOWS the container's scroll offset, so a single
 * scrape (or a walk that starts wherever the panel happens to be parked)
 * silently misses the trades outside that window. This tool:
 *   1. clicks the trade-list header tab (real CDP mouse, not .click());
 *   2. reads the visible rows;
 *   3. REWINDS the container to the top, so the walk below starts at the
 *      first trade instead of the window the panel happened to be parked
 *      on (a parked-bottom panel otherwise yields only the last ~10 rows);
 *   4. scrolls the container down, re-reads, and de-dupes by trade number
 *      until the panel's own trade count is reached or no new rows arrive;
 *   5. restores the scroll position the panel was left at;
 *   6. returns the collected rows in the panel's own (newest-first) order.
 *
 * COMPLETENESS CONTRACT (the point of this tool): the panel's trade count is
 * read from its trade-count card via readDeepStats (the trade list's own
 * DOM carries no total — its heading is followed by the column headers, and
 * a number found there is a TRADE number). Every result states `complete`,
 * `expected_trades`, `missing_trades` and, when the harvest fell short,
 * `incomplete_reason` + an INCOMPLETE note. A short harvest is therefore
 * loud, never silently success:true. `complete: null` means no total was
 * available, so completeness is UNVERIFIED — not complete.
 *
 * The `max_trades` cap limits how many rows are returned. Reaching the cap
 * is reported as an incomplete harvest (`incomplete_reason:
 * "max_trades cap reached"`), because a capped read is not a complete one.
 * The empty-table case (a range with zero trades) returns trade_count: 0
 * with an explanatory note rather than an error, and only claims
 * completeness when the panel confirms a zero-trade range.
 */
export async function getDeepTrades({ max_trades = 500, _deps } = {}) {
  const { evaluate } = _resolve(_deps);
  const cap = Math.max(1, Math.min(Number(max_trades) || 500, 5000));

  // Step 0 — read the panel's authoritative trade count BEFORE touching the
  // tabs. The trade list's own DOM carries no total (its heading is followed
  // by the column headers, so any number after it is a TRADE number — the old
  // regex read "10Long" off the first visible row and called it the total),
  // so the count comes from the trade-count card on the SUMMARY tab.
  //
  // ORDER MATTERS: readDeepStats() clicks the summary tab (icon 0) to scrape
  // its cards, and TradingView DESTROYS the trade table while the summary tab
  // is up (verified live: after readDeepStats the panel has 3 tables and none
  // of them is the trade list). Reading the count afterwards therefore leaves
  // the harvest with an empty table and a loop that instantly reports
  // "complete" — so the count is read first, and the trade-list tab is
  // (re)selected below, after it.
  // `null` means "no total available" (completeness UNVERIFIED); a real 0
  // is a legitimate answer — a range with zero closed trades — so the guard
  // accepts 0 and only rejects an unreadable/blank count.
  let knownTotal = null;
  const stats = await readDeepStats({ wait: false, _deps });
  if (stats.success && stats.trade_count !== null && stats.trade_count !== undefined && String(stats.trade_count).trim() !== '') {
    const n = Number(String(stats.trade_count).replace(/[^\d]/g, ''));
    if (Number.isFinite(n)) knownTotal = n;
  }

  // Step 1 — switch the panel to the trade-list tab. The two unlabeled icon
  // tabs in the header: index 0 = performance/summary, index 1 = trade list.
  // Use a real mouse event at the tab's centre so the panel's React handler
  // fires; a stray .click() on the range button would collapse the panel.
  const tabClicked = await evaluate(`
    (function() {
      try {
        var shell = document.querySelector('[class*="reportShell-" i]');
        if (!shell) return { ok: false, error: 'panel_not_open' };
        var tabs = [].slice.call(shell.querySelectorAll('[role="tab"]'));
        // The summary/trade-list tabs are the small icon tabs near the top
        // of the panel (height < 60, and not the analysis sub-tabs which are
        // lower on the page).
        var iconTabs = tabs.filter(function (b) {
          var r = b.getBoundingClientRect();
          return r.height > 0 && r.height < 60 && r.width < 60 && b.offsetParent !== null;
        });
        if (iconTabs.length < 2) return { ok: false, error: 'trade-list tab not found' };
        var target = iconTabs[1]; // index 1 = List of trades
        var r2 = target.getBoundingClientRect();
        // Report coordinates; the mouse event is dispatched by the caller
        // so a single evaluate doesn't mix a read and a side-effect. The
        // devicePixelRatio is included because CDP mouse events are
        // device-pixel but getBoundingClientRect is CSS-pixel.
        return { ok: true, x: Math.round(r2.x + r2.width / 2), y: Math.round(r2.y + r2.height / 2), dpr: window.devicePixelRatio || 1 };
      } catch (e) {
        return { ok: false, error: 'page-side: ' + String(e && e.message || e) };
      }
    })()
  `);
  if (!tabClicked || tabClicked.ok !== true) {
    const err = tabClicked?.error === 'panel_not_open'
      ? 'Strategy Tester panel not open — open it before reading the trade list.'
      : (tabClicked?.error || 'could not locate the trade-list tab');
    return { success: false, error: err, source: 'dom' };
  }

  // Click the tab with a real CDP mouse event, scaled CSS→device pixels
  // (dispatchMouseEvent expects device pixels; a CSS-pixel click misses on
  // HiDPI displays — see ui.js mouseClick).
  {
    const { x, y, dpr } = tabClicked;
    const { getClient } = _resolve(_deps);
    const client = await getClient();
    const dx = Math.round(x * (dpr || 1));
    const dy = Math.round(y * (dpr || 1));
    await client.Input.dispatchMouseEvent({ type: 'mouseMoved', x: dx, y: dy });
    await client.Input.dispatchMouseEvent({ type: 'mousePressed', x: dx, y: dy, button: 'left', buttons: 1, clickCount: 1 });
    await client.Input.dispatchMouseEvent({ type: 'mouseReleased', x: dx, y: dy, button: 'left' });
  }
  await new Promise(r => setTimeout(r, 800));

  const scrape = async () => evaluate(`
    (function() {
      try {
        ${CLEAN_SRC}
        var shell = document.querySelector('[class*="reportShell-" i]');
        if (!shell) return { ok: false, error: 'panel_not_open' };
        var text = (shell.innerText || '');
        var deep = /(^|\\s)DEEP(\\s|$)/.test(text);

        // Find the virtualised table: a <table> inside the panel whose header
        // row is the trade-list columns.
        var tables = shell.querySelectorAll('table');
        var table = null;
        for (var i = 0; i < tables.length; i++) {
          var head = (tables[i].querySelector('thead') || tables[i]).textContent;
          if (/Trade number/i.test(head)) { table = tables[i]; break; }
        }
        if (!table) return { ok: true, deep: deep, mode: deep ? 'deep' : 'standard', rows: [], empty: true, source: 'dom' };

        // Scroll container: the nearest scrollable ancestor of the table.
        var scroller = null;
        var sc = table;
        while (sc && sc !== shell) {
          if (sc.scrollHeight > sc.clientHeight + 4) { scroller = sc; break; }
          sc = sc.parentElement;
        }

        // Read the visible rows, splitting each cell on newline so the
        // exit/entry pair stays intact.
        var headerCells = [].slice.call(table.querySelectorAll('thead th')).map(function (c) { return (c.textContent || '').trim(); });
        var rows = [];
        [].slice.call(table.querySelectorAll('tbody tr')).forEach(function (tr) {
          var cells = [].slice.call(tr.querySelectorAll('td')).map(function (c) {
            return (c.innerText || '').split('\\n').map(function (x) { return x.trim(); }).filter(Boolean).join(' | ');
          });
          if (cells.length) rows.push(cells);
        });

        // The "List of trades" heading is followed IMMEDIATELY by the table's
        // own column headers ("Trade number Type Date and time ..."), so any
        // number after it is a TRADE NUMBER, not a total. Matching one there
        // (the old regex read "10Long" off the first visible row) reported
        // trade_count:10 on a 149-trade run — and the collector then stopped
        // "complete" after 10 rows. There is no trade-count text in this
        // tab's DOM at all, so no total is claimed here; the caller reads the
        // panel's authoritative count from its trade-count card via
        // readDeepStats and reports completeness against THAT.

        return {
          ok: true,
          deep: deep,
          mode: deep ? 'deep' : 'standard',
          headers: headerCells,
          rows: rows,
          scroll: scroller ? { top: scroller.scrollTop, height: scroller.clientHeight, scrollHeight: scroller.scrollHeight } : null,
          source: 'dom',
        };
      } catch (e) {
        return { ok: false, error: 'page-side: ' + String(e && e.message || e) };
      }
    })()
  `);

  const first = await scrape();
  if (!first || first.ok !== true) {
    return {
      success: false,
      error: first?.error === 'panel_not_open'
        ? 'Strategy Tester panel not open — open it before reading the trade list.'
        : (first?.error || 'trade-list scrape failed'),
      source: 'dom',
    };
  }
  if (first.empty) {
    // Zero rows is a valid answer, but only claim completeness when the
    // panel agrees the current range really has no trades — an empty table
    // while a deep run is recomputing is a mid-refresh artifact, not a
    // zero-trade range. `knownTotal` was read before the tab switch (Step 0).
    const emptyTotal = knownTotal;
    const emptyComplete = emptyTotal === null ? null : emptyTotal === 0;
    return {
      success: true,
      mode: first.mode,
      deep: first.deep,
      trade_count: emptyTotal ?? 0,
      collected: 0,
      unique_collected: 0,
      complete: emptyComplete,
      complete_source: emptyTotal === null ? 'unverified' : 'panel_trade_count',
      expected_trades: emptyTotal,
      missing_trades: emptyComplete === true ? 0 : emptyTotal,
      incomplete_reason: emptyComplete === true
        ? null
        : 'the panel did not confirm a zero-trade range, so an empty table cannot be proven complete',
      max_trades_cap: cap,
      headers: first.headers || [],
      trades: [],
      empty: true,
      note: emptyComplete === true
        ? 'The per-trade table has no rows for the current range (zero closed trades).'
        : 'The per-trade table rendered no rows, but the panel did not confirm a zero-trade range — a deep run mid-recompute shows an empty table. Retry to confirm.',
      source: 'dom',
    };
  }

  // Scroll/collect loop. De-dupe by the trade-number column (index 0) which
  // is unique even though rows show an exit/entry pair.
  const collected = {};
  const order = [];
  const ingest = (rows) => {
    for (const row of rows) {
      const id = String(row[0] || '');
      if (!id || collected[id]) continue;
      collected[id] = row;
      order.push(id);
    }
  };
  ingest(first.rows);

  // ── Rewind to the top of the virtualised list BEFORE walking it ──────────
  // Kendo renders only the window at the current scroll offset, so a walk
  // that starts wherever the panel happened to be parked silently SKIPS
  // every trade above it: on the captain's 149-trade run the panel was
  // parked at the bottom, the walk saw rows 10→1 and stopped at the
  // bottom edge, and the tool reported success:true with 10 of 149 trades.
  // Scrolling to 0 first makes the walk cover the whole list deterministically.
  // The position is restored when the harvest ends (see below).
  const scrollTo = async (targetTop) => evaluate(`
    (function() {
      var shell = document.querySelector('[class*="reportShell-" i]');
      if (!shell) return null;
      var table = null;
      var tables = shell.querySelectorAll('table');
      for (var i = 0; i < tables.length; i++) {
        if (/Trade number/i.test((tables[i].querySelector('thead') || tables[i]).textContent)) { table = tables[i]; break; }
      }
      if (!table) return null;
      var sc = table;
      while (sc && sc !== shell) {
        if (sc.scrollHeight > sc.clientHeight + 4) break;
        sc = sc.parentElement;
      }
      if (!sc) return null;
      var prev = sc.scrollTop;
      sc.scrollTop = ${Math.max(0, Number(targetTop) || 0)};
      sc.dispatchEvent(new Event('scroll', { bubbles: true }));
      return { prev: prev, top: sc.scrollTop, scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight };
    })()
  `);

  let scroller = first.scroll;
  let rewinded = false;
  if (scroller && scroller.top > 4) {
    const rew = await scrollTo(0);
    if (rew) {
      rewinded = true;
      // Kendo re-renders the top window lazily; give it a moment, then read
      // the fresh window rather than trusting the pre-scroll scrape.
      await new Promise(r => setTimeout(r, 500));
      const topRead = await scrape();
      if (topRead && topRead.ok === true && !topRead.empty) {
        ingest(topRead.rows);
        scroller = topRead.scroll || scroller;
      }
    }
  }

  // `knownTotal` was read BEFORE the tab switch (see Step 0): readDeepStats
  // switches the panel to the summary tab, which destroys the trade table, so
  // reading it here would empty the harvest mid-collection. Its early-stop
  // and the completeness contract both run against that value.

  let guard = 0;
  const MAX_SCROLLS = 400; // hard cap so a mis-detected scroller can't hang.
  while (scroller && guard < MAX_SCROLLS) {
    // Stop only when the harvest is KNOWN complete: the panel's own total
    // was read AND every trade in it has been collected. Reaching `cap` is
    // also a stop, but it is reported as an incomplete harvest below — a
    // capped read is not a complete one.
    const atTotal = knownTotal && Object.keys(collected).length >= knownTotal;
    if (atTotal || Object.keys(collected).length >= cap) break;
    // Scroll one viewport down and re-read.
    await evaluate(`
      (function() {
        var shell = document.querySelector('[class*="reportShell-" i]');
        if (!shell) return false;
        var table = null;
        var tables = shell.querySelectorAll('table');
        for (var i = 0; i < tables.length; i++) {
          if (/Trade number/i.test((tables[i].querySelector('thead') || tables[i]).textContent)) { table = tables[i]; break; }
        }
        var sc = table;
        while (sc && sc !== shell) {
          if (sc.scrollHeight > sc.clientHeight + 4) break;
          sc = sc.parentElement;
        }
        if (!sc) return false;
        // Kendo's virtual grid re-renders lazily: a small scroll step settles
        // back onto the same window of rows and the loop makes no progress.
        // Jump two viewports at a time and let it settle — the de-dupe in the
        // collector absorbs the overlap between windows.
        sc.scrollTop = Math.min(sc.scrollHeight, sc.scrollTop + sc.clientHeight * 2);
        sc.dispatchEvent(new Event('scroll', { bubbles: true }));
        return true;
      })()
    `);
    await new Promise(r => setTimeout(r, 450));
    const probe = await scrape();
    if (!probe || probe.ok !== true || probe.empty) break;
    const before = Object.keys(collected).length;
    ingest(probe.rows);
    // No progress AND we are not at the bottom → stop. No progress at the
    // bottom means the list is fully drained.
    const atBottom = scroller && scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 10;
    if (Object.keys(collected).length === before && atBottom) break;
    if (Object.keys(collected).length === before && !atBottom && guard > 2) break;
    scroller = probe.scroll;
    guard++;
  }

  // Restore the user's scroll position so a read does not leave their panel
  // scrolled somewhere else (the harvest walked the whole list).
  if (rewinded) {
    await scrollTo(Number(first.scroll?.top || 0));
  }

  // The panel lists trades NEWEST-FIRST (149 → 1), and the harvest ingests
  // in scroll order, so the raw collection order depends on where the
  // container was parked when the read started. Re-derive the panel's own
  // ordering from the trade numbers (the column-0 values are "<n>Long",
  // highest number first) so the output order is the panel's regardless of
  // the starting scroll position. Rows whose number is not numeric keep
  // their ingest order at the end.
  const ordered = order.filter((id) => collected[id]).map((id) => collected[id]);
  const numeric = [];
  const other = [];
  ordered.forEach((row, i) => {
    const n = Number(String(row[0] || '').replace(/[^\d]/g, ''));
    if (Number.isFinite(n)) numeric.push({ n, row });
    else other.push({ n: -Infinity, row, i });
  });
  numeric.sort((a, b) => b.n - a.n);

  const trades = [...numeric, ...other]
    .map((e) => e.row)
    .slice(0, cap)
    .map((row) => {
      const out = {};
      const headers = first.headers || [];
      headers.forEach((h, i) => { out[h] = row[i] ?? null; });
      out.Trade_number = row[0];
      return out;
    });

  // ── Completeness contract ───────────────────────────────────────────────
  // A silently short harvest is the dangerous failure class: 83 of 149 rows
  // returned with success:true reads as "the whole list is here". Every
  // result now states, explicitly, whether the harvest is complete and —
  // when it is not — how many trades the panel reports, how many were
  // collected, how many are missing, and why.
  const harvested = Object.keys(collected).length;
  const complete = knownTotal ? harvested >= knownTotal : null;
  const missing = complete === true ? 0 : Math.max(0, (knownTotal || harvested) - harvested);

  // `complete: null` means the panel never reported a total, so the harvest
  // cannot be proven complete — it is reported as UNVERIFIED, never as
  // complete, and `note` says so.
  let note;
  let incompleteReason = null;
  if (harvested >= cap && (knownTotal === null || harvested < knownTotal)) {
    incompleteReason = 'max_trades cap reached';
  } else if (complete === null) {
    incompleteReason = 'the panel did not report a total trade count, so completeness could not be verified';
  } else if (complete === false) {
    incompleteReason = 'the scroll/collect loop stopped before every trade was read';
  }
  if (incompleteReason) {
    note = `INCOMPLETE harvest: collected ${harvested} of ${knownTotal ?? 'unknown'} trade(s) (${missing} missing) — ${incompleteReason}. ` +
      'Pass a larger max_trades (or open the trade list and scroll it) to read the rest; do not treat this list as the full trade set.';
  } else if (complete === true) {
    note = `Complete harvest: all ${harvested} trade(s) reported by the panel were collected from the virtualised trade list.`;
  }

  return {
    success: true,
    deep: first.deep,
    mode: first.mode,
    source: 'dom',
    trade_count: knownTotal || harvested,
    collected: trades.length,
    unique_collected: harvested,
    complete,
    complete_source: complete === null ? 'unverified' : 'panel_trade_count',
    expected_trades: knownTotal,
    missing_trades: missing,
    incomplete_reason: incompleteReason,
    max_trades_cap: cap,
    headers: first.headers || [],
    trades,
    note,
  };
}

// ---------------------------------------------------------------------------
// R4 — strategy_set_broker_settings (Settings gear → 7 inputs → Ok → read-back)
// ---------------------------------------------------------------------------

/**
 * Broker-emulator settings fields, in the deterministic on-screen order the
 * Settings dialog exposes them (verified live against TV 3.5.1 — the labels
 * are NOT in each input's ancestor chain, so the mapping is positional):
 *
 *   0 initial_capital   (USD)
 *   1 order_size        (% of equity or contracts)
 *   2 pyramiding        (number)
 *   3 commission        (value; unit is a separate dropdown: Percent/Contract)
 *   4 long_leverage     ("1x" style)
 *   5 short_leverage    ("1x" style)
 *   6 slippage          (ticks)
 *
 * The tool opens the gear, writes the requested fields via the React-friendly
 * value setter (each in its own evaluate — a single multi-write is
 * clobbered by React's re-render), reads every field back, then commits
 * with Ok. Values that did not take are reported in `mismatches` and the
 * call returns success:false (the dialog is left open so it can be fixed).
 */
const BROKER_FIELDS = [
  'initial_capital',
  'order_size',
  'pyramiding',
  'commission',
  'long_leverage',
  'short_leverage',
  'slippage',
];

export async function setBrokerSettings({ initial_capital, order_size, pyramiding, commission, long_leverage, short_leverage, slippage, _deps } = {}) {
  const { evaluate } = _resolve(_deps);

  // Normalise the requested writes.
  const requested = {};
  for (const f of BROKER_FIELDS) {
    const v = { initial_capital, order_size, pyramiding, commission, long_leverage, short_leverage, slippage }[f];
    if (v !== undefined) requested[f] = String(v).trim();
  }
  const requestedKeys = Object.keys(requested);
  if (requestedKeys.length === 0) {
    throw new Error('setBrokerSettings: pass at least one of initial_capital, order_size, pyramiding, commission, long_leverage, short_leverage, slippage.');
  }

  const fieldIndex = {};
  BROKER_FIELDS.forEach((f, i) => { fieldIndex[f] = i; });
  const writes = requestedKeys.map((f) => ({ field: f, index: fieldIndex[f], value: requested[f] }));

  // Step 1 — open the Settings gear (a real mouse event; a stray .click()
  // in the panel can collapse the Strategy Tester).
  const gear = await evaluate(`
    (function() {
      try {
        var shell = document.querySelector('[class*="reportShell-" i]');
        if (!shell) return { ok: false, error: 'panel_not_open' };
        // If a settings dialog is already open (previous call left it there),
        // reuse it — no need to re-open.
        var dlg = document.querySelector('[role="dialog"], [data-dialog-name]');
        var inputs = dlg ? [].slice.call(dlg.querySelectorAll('input')) : [];
        if (inputs.some(function (i) { return i.offsetParent !== null && i.getBoundingClientRect().width > 0; })) {
          return { ok: true, already_open: true };
        }
        var btns = [].slice.call(shell.querySelectorAll('button, [role="button"]'));
        var gearBtn = btns.find(function (b) {
          return b.offsetParent !== null && (b.getAttribute('aria-label') || '') === 'Settings';
        });
        if (!gearBtn) return { ok: false, error: 'Settings button not found in the Strategy Tester header' };
        var r = gearBtn.getBoundingClientRect();
        return {
          ok: true,
          x: Math.round(r.x + r.width / 2),
          y: Math.round(r.y + r.height / 2),
          dpr: window.devicePixelRatio || 1,
        };
      } catch (e) {
        return { ok: false, error: 'page-side: ' + String(e && e.message || e) };
      }
    })()
  `);
  if (!gear || gear.ok !== true) {
    const err = gear?.error === 'panel_not_open'
      ? 'Strategy Tester panel not open — open it before changing broker settings.'
      : (gear?.error || 'could not open the Settings dialog');
    return { success: false, error: err, source: 'dom' };
  }
  if (!gear.already_open) {
    const { getClient } = _resolve(_deps);
    const client = await getClient();
    const dx = Math.round(gear.x * gear.dpr);
    const dy = Math.round(gear.y * gear.dpr);
    await client.Input.dispatchMouseEvent({ type: 'mouseMoved', x: dx, y: dy });
    await client.Input.dispatchMouseEvent({ type: 'mousePressed', x: dx, y: dy, button: 'left', buttons: 1, clickCount: 1 });
    await client.Input.dispatchMouseEvent({ type: 'mouseReleased', x: dx, y: dy, button: 'left' });
  }

  // Step 2 — wait for the dialog's inputs to mount.
  let dialogReady = false;
  for (let i = 0; i < 20; i++) {
    dialogReady = await evaluate(`
      (function() {
        var dlg = document.querySelector('[role="dialog"], [data-dialog-name]');
        if (!dlg) return 0;
        var n = 0;
        for (var i = 0; i < dlg.querySelectorAll('input').length; i++) {
          var el = dlg.querySelectorAll('input')[i];
          if (el.offsetParent !== null && el.getBoundingClientRect().width > 0) n++;
        }
        return n;
      })()
    `);
    if (Number(dialogReady) >= 7) { dialogReady = true; break; }
    await new Promise(r => setTimeout(r, 250));
  }
  if (!dialogReady) {
    return {
      success: false,
      error: 'Settings dialog did not expose its inputs (expected 7 visible fields)',
      source: 'dom',
    };
  }

  // Step 3 — write each requested field. One evaluate per field: React's
  // re-render clobbers a multi-field write that lands in the same tick.
  const before = {};
  const writeProbes = [];
  for (const w of writes) {
    const beforeVal = await evaluate(`
      (function() {
        var dlg = document.querySelector('[role="dialog"], [data-dialog-name]');
        if (!dlg) return null;
        var vis = [].slice.call(dlg.querySelectorAll('input')).filter(function (i) {
          return i.offsetParent !== null && i.getBoundingClientRect().width > 0;
        });
        return vis[${w.index}] ? vis[${w.index}].value : null;
      })()
    `);
    before[w.field] = beforeVal;

    const escVal = JSON.stringify(w.value);
    const wRes = await evaluate(`
      (function() {
        var dlg = document.querySelector('[role="dialog"], [data-dialog-name]');
        if (!dlg) return { ok: false, error: 'dialog closed mid-write' };
        var vis = [].slice.call(dlg.querySelectorAll('input')).filter(function (i) {
          return i.offsetParent !== null && i.getBoundingClientRect().width > 0;
        });
        var el = vis[${w.index}];
        if (!el) return { ok: false, error: 'input ' + ${w.index} + ' not visible' };
        // React-friendly value set: bypass the native setter so React's
        // onChange handler actually fires.
        var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, ${escVal});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: el.value };
      })()
    `);
    writeProbes.push({ field: w.field, result: wRes });
    await new Promise(r => setTimeout(r, 120));
  }

  // Step 4 — read every requested field back to confirm it took.
  const readbacks = {};
  for (const w of writes) {
    readbacks[w.field] = await evaluate(`
      (function() {
        var dlg = document.querySelector('[role="dialog"], [data-dialog-name]');
        if (!dlg) return null;
        var vis = [].slice.call(dlg.querySelectorAll('input')).filter(function (i) {
          return i.offsetParent !== null && i.getBoundingClientRect().width > 0;
        });
        return vis[${w.index}] ? vis[${w.index}].value : null;
      })()
    `);
  }

  const mismatches = writes
    .filter((w) => String(readbacks[w.field] ?? '').replace(/[^0-9A-Za-z.]/g, '').toLowerCase() !== String(w.value).replace(/[^0-9A-Za-z.]/g, '').toLowerCase())
    .map((w) => ({ field: w.field, requested: w.value, read_back: readbacks[w.field] }));

  // Step 5 — commit with Ok only when everything took.
  let committed = false;
  if (mismatches.length === 0) {
    const commitRes = await evaluate(`
      (function() {
        var dlg = document.querySelector('[role="dialog"], [data-dialog-name]');
        if (!dlg) return { ok: false, error: 'dialog closed before commit' };
        var btns = [].slice.call(dlg.querySelectorAll('button'));
        var submit = btns.find(function (b) {
          var t = (b.textContent || '').trim();
          return /^(Ok|OK|D\u2019accord|Accepter|Appliquer|Apply|Apply)$/i.test(t) && b.offsetParent !== null;
        });
        if (!submit) return { ok: false, error: 'commit button (Ok) not found in the dialog' };
        submit.click();
        return { ok: true };
      })()
    `);
    if (!commitRes || commitRes.ok !== true) {
      return {
        success: false,
        error: commitRes?.error || 'could not commit the Settings dialog',
        readbacks,
        mismatches: [],
        before,
        source: 'dom',
      };
    }
    await new Promise(r => setTimeout(r, 500));
    committed = true;
  }

  return {
    success: mismatches.length === 0,
    committed,
    applied: committed ? readbacks : null,
    readbacks,
    before,
    mismatches,
    note: mismatches.length
      ? 'some fields did not take (leverage fields may need a "1x"-shaped value; commission unit is a separate dropdown). The dialog was left open — fix the values and commit manually, or retry with corrected input.'
      : undefined,
    source: 'dom',
  };
}
