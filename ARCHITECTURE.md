# Architecture

The dashboard charts the resource-cost history that the [Budget Gate Action](https://github.com/BudgetGate/soroban-budget-action) writes. How it fits with the Action and [soroban-budget-core](https://github.com/BudgetGate/soroban-budget-core) is in [core's ARCHITECTURE.md](https://github.com/BudgetGate/soroban-budget-core/blob/main/ARCHITECTURE.md).

## Data flow

```
history.json on the repo's history branch          the browser
(written by the Action on default-branch pushes)   ┌───────────────────────────────┐
  raw.githubusercontent.com/... (https://)  ──────►│ api.ts   fetch + validate      │
  github://owner/repo/ref/path (Contents API) ────►│ metrics.ts  series per metric  │
                                                   │ trends.ts   trend alerts       │
  no URL: built-in sample history ────────────────►│ pages/, components/  charts    │
                                                   └───────────────────────────────┘
```

- **`src/api.ts`** loads the history. An `https://` URL is fetched directly; a `github://` URL goes through the GitHub Contents API without a token, with the raw media type so files over 1 MB load, cached until the response's `max-age`. Every history is checked before use (a `snapshots` array, each with a supported `schema_version` and a `functions` array), and a GitHub rate limit becomes its own error with the retry time. With no URL, the built-in sample history is shown under a "Sample data" note.
- **`src/useHistory.ts`** loads the chosen source and gives the page one state: loading, ready, empty, rate-limited or failed. Reloading the same source keeps the loaded history, and `refresh` says whether the reload is running or failed; another source drops it at once. An answer to an older request is ignored, and the older request is cancelled. Every load stops after 30 seconds, and a slow first load offers a Cancel button after 5 seconds (#109).
- **`src/historyFile.ts`** writes the loaded history, or a part of it, as a file the dashboard can load again. A `dashboard_note` next to `snapshots` marks a part, and numbers that are not measurements (the sample, or test data from `scripts/generate-history.ts`); the page labels such a file when it is loaded.
- **`src/metrics.ts`** turns snapshots into chart series and per-function tables, and holds the regression rule (10% by default) and the cost jump list. A value that is missing, `null` or ambiguous (a function name repeated in one snapshot) is a gap, never `0`.
- **`src/trends.ts`** finds trend alerts: a metric heading toward the cap alert level (80% by default) within 10 commits, or creeping up in each of the last 3 measurements by the creep limit (10% or more by default) in total.
- **`src/thresholds.ts`** holds the reader's own limits, kept in this browser (`localStorage`) with defaults and validation; the page passes them to `metrics.ts` and `trends.ts`.
- **`src/pages/Dashboard.tsx`** and **`src/components/`** render the summary cards, the three charts (CPU instructions, read/write bytes, footprint entries) and the drill-down tables.

## Key decisions

- **No backend and no database.** The history is a public file the Action already writes, so the site is static (Vite build on Vercel) and holds nothing of its own.
- **No tokens in the browser.** Anything in a `VITE_*` variable ships to every visitor, so the dashboard only reads public files and handles unauthenticated rate limits visibly instead.
- **Recent sources stay local.** Successfully loaded URLs are kept in this browser's `localStorage` (last 5), filtered so userinfo and token-like queries are never stored; blocked storage is ignored, and the list can be cleared in the UI.
- **Gaps instead of guesses.** A missing measurement is drawn as a gap, so a chart never shows a value that was not measured.
- **Strict headers.** `vercel.json` sends a Content Security Policy, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer` and a `Permissions-Policy`.
