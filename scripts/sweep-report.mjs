#!/usr/bin/env node
/** Regenerate published sweep tables FROM trial records (never hand-fill).
 * Usage: node scripts/sweep-report.mjs <trials.jsonl> <out.md> [--csv <out.csv> --title "..."]
 * Re-parses raw cards with the current parser so old JSONL gains gross/avg/PF fixes;
 * empty-card cells become no-trades with a reason. */
import { readFileSync, writeFileSync } from 'node:fs';
import { parsePanelStats, buildCsv, buildReportTables, EMPTY_STATS_REASON } from '../src/core/sweep.js';
const [jsonl, out, ...rest] = process.argv.slice(2);
if (!jsonl || !out) { console.error('usage: sweep-report.mjs <trials.jsonl> <out.md> [--csv file] [--title t]'); process.exit(2); }
const title = rest.includes('--title') ? rest[rest.indexOf('--title') + 1] : 'MES1! sweep results';
const csvOut = rest.includes('--csv') ? rest[rest.indexOf('--csv') + 1] : null;
const records = readFileSync(jsonl, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).map(r => {
  const p = parsePanelStats({ key_stats: r.raw_key_stats || {}, analysis_cards: r.raw_analysis_cards || {}, mode: 'deep', range: r.range_read_back });
  const empty = !r.raw_key_stats || !Object.keys(r.raw_key_stats).length || p.net_pnl == null;
  if (empty && r.status !== 'failed') return { ...r, status: 'no-trades', empty_reason: EMPTY_STATS_REASON, ...p, net_pnl: null, gross_pnl: null, profit_factor: null, win_rate_pct: null, max_drawdown: null, avg_trade: null, total_trades: null };
  return { ...r, ...p, gross_pnl: p.gross_pnl, avg_trade: p.avg_trade, profit_factor: p.profit_factor };
});
writeFileSync(out, buildReportTables(records, { title }));
if (csvOut) writeFileSync(csvOut, buildCsv(records));
console.error(`wrote ${out}${csvOut ? ' + ' + csvOut : ''} from ${records.length} records`);
