import { z } from 'zod';
import { boolish } from './_validation.js';
import { jsonResult } from './_format.js';
import * as core from '../core/strategy.js';

export function registerStrategyTools(server) {
  server.tool(
    'strategy_set_deep_bt_range',
    'Set the Deep Backtesting date range in the Strategy Tester header via the calendar picker. Opens the date-range modal, fills both YYYY-MM-DD inputs via React-friendly setter, clicks the locale-appropriate submit button (Select / Sélectionner / Apply / OK), verifies the displayed range updated. Requires the Strategy Tester panel to be open and a strategy to be loaded on the chart.',
    {
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Start date YYYY-MM-DD (e.g., "2024-01-01")'),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('End date YYYY-MM-DD (e.g., "2024-12-31")'),
    },
    async ({ from, to }) => {
      try { return jsonResult(await core.setDeepBacktestRange({ from, to })); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    }
  );

  server.tool(
    'strategy_set_deep_bt_preset',
    'Set the Deep Backtesting range from a named preset (last_7_days, last_30_days, last_90_days, last_365_days, entire_history) — the cheap alternative to strategy_set_deep_bt_range. Instead of driving the calendar picker (which can need ~155 arrow clicks to cross years plus a day-cell click before the submit button enables), it opens the Testing-period menu and clicks the one preset item, matching it by menu structure rather than by English text so a non-English client still works. Selecting a deep range recomputes the backtest (a 16-year run took ~20 s live), so the result confirms the change by reading the panel header back and can be followed by polling strategy_read_deep_stats. Premium-only: without a Premium subscription the Strategy Tester is in standard backtest mode and this call has no effect. Requires the Strategy Tester panel to be open and a strategy to be loaded on the chart.',
    {
      preset: z.enum(['last_7_days', 'last_30_days', 'last_90_days', 'last_365_days', 'entire_history']).describe('Named preset range to select in the Testing-period menu'),
    },
    async ({ preset }) => {
      try { return jsonResult(await core.setDeepBacktestPreset({ preset })); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    }
  );

  server.tool(
    'strategy_read_deep_stats',
    'Read the Strategy Tester panel\'s key stats, performance-analysis cards and trade count straight off the DOM panel — the only surface that carries Premium Deep Backtest results. While a DEEP range is selected, the internal _reportData still holds the STANDARD backtest, so data_get_strategy_results / data_get_trades / data_get_equity will show different numbers; this tool reports the mode it observed ("deep" or "standard") plus the date range so the two can never be mixed. Guards the brief "undefined" window while a deep run recomputes: if the key-stat cards are mid-refresh it reports recomputing:true instead of returning garbage. Requires the Strategy Tester panel to be open.',
    {
      wait: boolish.optional().describe('Poll until the panel holds real values (key-stat cards stop showing undefined) instead of returning a recomputing:true result (default false)'),
      wait_timeout_ms: z.coerce.number().optional().describe('Max time to poll when wait:true (default 45000)'),
    },
    async ({ wait, wait_timeout_ms }) => {
      try {
        return jsonResult(await core.readDeepStats({
          wait,
          wait_timeout_ms,
        }));
      }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    }
  );

  server.tool(
    'strategy_get_equity_summary',
    'Read the equity chart legend numbers (Cumulative P&L / Buy & hold / Margin calls) from the Strategy Tester panel as plain text. The legend shows the value under the current cursor position, so it is a spot read, not a time-stamped series — for the full equity curve point series use strategy_get_deep_equity_curve. Reports the mode (deep/standard) it observed. Requires the Strategy Tester panel to be open.',
    {},
    async () => {
      try { return jsonResult(await core.getEquitySummary()); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    }
  );

  server.tool(
    'strategy_get_deep_equity_curve',
    'Read the Strategy Tester Performance-tab equity curve as a TIME-STAMPED point series for the Premium deep backtest. The canvas itself carries no DOM data, but the backtest report object feeding it lives in the panel\'s React hook state; this tool walks that state and returns each point as {time_ms, value, high, low} (value = cumulative P&L at that bar, high/low = bar P&L excursion), plus net_profit, buy_and_hold_return, currency, the backtest date range, and the observed mode (deep/standard). The last point\'s value reconciles with the deep-run Total PnL, so this is the curve, not a summary. If the report hook is genuinely unreachable in the running build, the tool never fabricates or pixel-reads a series — it returns curve_available:false with the DOM legend values and an explicit note that the point series is unavailable. max_points caps the series returned (default 500, hard cap 5000); truncation is reported via equity_total_points / equity_truncated, and equity_last_ms / equity_last_value always carry the full series end (the deep-run total) unclipped so a capped window is never mistaken for the final equity of the curve. Requires the Strategy Tester panel to be open.',
    {
      max_points: z.coerce.number().optional().describe('Maximum equity points to return (default 500, capped at 5000). When the curve is longer, the result is truncated and says so.'),
    },
    async ({ max_points }) => {
      try { return jsonResult(await core.getDeepEquityCurve({ max_points })); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    }
  );

  server.tool(
    'strategy_get_deep_trades',
    'Read the per-trade table on the Strategy Tester "List of trades" tab, scrolling and de-duplicating the virtualised rows (only ~12 of N rows are in the DOM at a time). Rewinds the table to the top before walking it, so the harvest starts at the first trade rather than wherever the panel was parked. Every result reports completeness explicitly: complete (true/false/null=unverified because no panel total was available), expected_trades, missing_trades and incomplete_reason, so a short harvest is never silently success:true. max_trades caps how many rows are returned (default 500, capped at 5000) and reaching the cap is reported as an incomplete harvest. Works in both deep and standard mode and reports which. Requires the Strategy Tester panel to be open.',
    {
      max_trades: z.coerce.number().optional().describe('Maximum trades to return (default 500, capped at 5000)'),
    },
    async ({ max_trades }) => {
      try { return jsonResult(await core.getDeepTrades({ max_trades })); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    }
  );

  server.tool(
    'strategy_set_broker_settings',
    'Drive the Strategy Tester Settings dialog: write initial_capital / order_size / pyramiding / commission / long_leverage / short_leverage / slippage, read each field back to confirm it took, then commit with Ok. Pass only the fields you want to change. If a field does not take (leverage needs "1x"-shaped values; commission unit is a separate dropdown), the dialog is left open and mismatches are reported. Requires the Strategy Tester panel to be open.',
    {
      initial_capital: z.string().optional().describe('Initial capital, e.g. "100000"'),
      order_size: z.string().optional().describe('Default order size as a percentage of equity, e.g. "100"'),
      pyramiding: z.string().optional().describe('Pyramiding (number of positions that may be added), e.g. "1"'),
      commission: z.string().optional().describe('Commission value (unit is a separate dropdown), e.g. "0"'),
      long_leverage: z.string().optional().describe('Long leverage in "Nx" form, e.g. "1x"'),
      short_leverage: z.string().optional().describe('Short leverage in "Nx" form, e.g. "1x"'),
      slippage: z.string().optional().describe('Slippage in ticks, e.g. "0"'),
    },
    async (args) => {
      try { return jsonResult(await core.setBrokerSettings(args)); }
      catch (err) { return jsonResult({ success: false, error: err.message }, true); }
    }
  );
}
