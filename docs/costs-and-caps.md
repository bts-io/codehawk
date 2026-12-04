# Models and costs

## Choose models

Choose provider and model routes in [`.github/codehawk.json`](configuration.md#models-and-spend-caps) on the default branch. Set per-role routes under `jobs` and add ordered `fallbacks` where needed.

Direct connections send only their own authentication and no Cloudflare headers. Cloudflare connections send usage metadata and disable Gateway payload logging. Prompts and response payloads are not logged by Code Hawk. Review each provider's own data policy for any source you send to it.

## Token accounting

Each run has one spend tracker. Before a call, it reserves the most the call could cost: the estimated prompt (one token per three characters) plus the largest answer allowed, at the trusted profile's price or the model's rate in `packages/action/src/prices.ts`. A capped run refuses a reservation when tracked spend and outstanding reservations would exceed its budget.

Unknown models use a ceiling of $10 input and $50 output per million tokens. Compatible endpoints always use that ceiling unless their trusted profile declares a positive `price`, even when the model name matches the built-in table. Only trusted profile prices can override these rates.

Retries, JSON repair, fallback profiles, and concurrent roles share one ledger. Uncertain transport failures and unreadable successful responses settle at the full reservation before another attempt. A valid answer with missing or invalid usage settles at the ceiling, marked estimated, rather than counting as free. HTTP failures release their hold. Summaries show model totals plus profile and connection totals, so fallback spend is visible. The tracker estimates local spend. Check provider billing for actual charges.

## Spend limits by job

The `caps.<job>` setting on the default branch sets the spend limit. Omit it or set it to `null` for an uncapped job. The automatic setup pull request starts with a 1 USD cap per review and a 0.10 USD cap per reply. Set a cap in the [setup page](setup-page.md), through a [settings command](settings-commands.md), or by editing `caps` in `.github/codehawk.json`.

- PR review uses at most 12,000 input and 6,000 output tokens per chunk. A cap stops remaining chunks and preserves the previous fully reviewed checkpoint. The summary shares its ledger.
- Replies have their own `pr_reply` cap and the existing per-PR reply count limit.
- Weekly review reads the area in batches, with one find call per batch when both finders share a model and two otherwise, and checks each batch's findings before the next. Findings left unchecked by a cap are never filed, and their files stay to review. Files a cap stops before are reviewed first by the next run of the area.
- Labelled and requested fixes use the `fix_issues` run cap and `fix_issues_per_issue` inner cap on one shared ledger. Both may be uncapped.
- Browser planning, driving and diagnosis share `caps.flows`, including fallbacks.
- Static PR scan makes no model calls.

Every model job writes `Model spend $X.XXXX (uncapped)` or `Model spend $X.XXXX of the $N cap` to its log and step summary. Setup failures report zero spend. Provider checks have no model spend. Request limits, timeouts, output limits, finding limits and isolation still apply to uncapped runs.
