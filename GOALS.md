# Performance → Goal / Statistics

Maintenance: `goals.js` contains the date-range, daily P&L, goal progress and streak helpers plus the Goal UI controller. `goals.css` is scoped to the Goal panel/dialog. `index.html` contains its markup and existing Performance statistics integration. No dependencies, database migrations, or new main navigation tabs.

## Data and calculation

Goals are stored as `state.goals` in the existing per-user `bloom_user_data.data` JSON snapshot. The existing `saveState()` → `wbb_trade_save` RPC, optimistic version check, cloud refresh, login and complete JSON backup paths are unchanged. Goal writes do not change `entries`; the existing Wealth sync triggers return early when entries are unchanged.

Each goal has id, name, period, inclusive start/end dates, positive USD target and revision history. The target is **additional trading profit during the period**, so starting period P&L is $0 (not account equity). Progress sums recorded entries by date, through the earlier of today (Singapore) and the end date. No deposits, withdrawals, forecasts or invented daily records. The ended goal result is reconstructed from the original date range and corrected source entries; subsequent dates cannot affect it. Prior target/deadline/name and achievement at adjustment are preserved in revisions. No automatic target changes or carry-forward. Streak counts use successive recorded trading days; zero breaks a streak; average/win rate include zero-P&L recorded days. Existing entry-based statistics remain.

## Testing & publishing

Run `node tests/goals.test.cjs` for date ranges, backdating, positive/negative and over-target progress, deadline cutoffs and revision history. The page remains plain HTML/JS/CSS on the existing GitHub Pages branch. On changes, bump the version in index.html and service worker cache; keep the two versioned Goal asset URLs aligned. Verify the actual Pages response and app after deployment. Do not alter the existing P&L sync SQL or authentication for a Goal-only change.
