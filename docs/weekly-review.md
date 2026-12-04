# Weekly repository review

`weekly-review.yml` runs on a schedule or by manual dispatch. It checks out the chosen branch and reads one area at a time, with the repository configuration and optional project rules.

## Areas and confirmation

Place area Markdown files in `.claude/rules/`, or set `weekly.areas_dir`. List the area's file globs under `paths` in the frontmatter. For example, save this as `.claude/rules/checkout.md` in a repository that has a `src/checkout/` directory:

```markdown
---
paths:
  - "src/checkout/**"
---

The server recalculates order totals before writing an order.
```

Area filenames rotate in sorted order by ISO week. Pass `area: checkout` to choose the area explicitly. The review reads every file of the area in batches of up to `context_tokens`, with the project's rules and the area rule at the top of each batch, and splits a large file into sections that keep its line numbers. When the `weekly_security` and `weekly_bug` jobs resolve to the same model, one call per batch looks for security faults and bugs together. Different models keep a call each. Data files (`.csv`, `.tsv`, `.jsonl`, `.ndjson`) and `weekly.exclude_paths` are left out and counted apart. Unconfirmed findings, duplicates, unchecked findings and the files still to review stay in the summary. A normal run posts a summary issue and closes that summary. `dry_run` prints the result instead.

Each batch's findings are checked before the next batch starts, so a file counts as reviewed only once every batch it is in has been searched and every finding from those batches checked. The summary issue carries a hidden, compressed record of the commit and the files still to review. The next run of the same area reads the newest record from a bot-opened summary issue and reviews those files and every file changed since that commit first, then the files already reviewed and unchanged. A record is ignored, and the area starts over, when the area's paths or `weekly.exclude_paths` changed, when its commit is not in the checkout's history, or when it is too large to carry. A dry run records nothing. The run fails if a finder or checker call fails for a reason other than the spend cap. It also fails if it cannot finish any of the files it had to review, with an exception for a missing checker.

## A second model checks each finding

Weekly review files a finding only after a second model with a different model ID checks it against the cited files and their direct imports. When the missing model is the only problem, the run succeeds and lists the affected findings under **Not checked**.

Add `jobs.weekly_confirm` to the existing settings in `.github/codehawk.json` on the default branch. Pick a model different from the models used to find issues.

```json
{ "jobs": { "weekly_confirm": { "model": "a-different-model" } } }
```

If the checker uses a different provider, set `provider` in `weekly_confirm` and forward its secret from the [weekly caller workflow](#weekly-caller).

## Weekly caller

Save as `.github/workflows/weekly-review.yml`, enable `WEEKLY_REVIEW_ENABLED` and install the CodeHawk App. For a first run, use manual dispatch with **dry_run** checked. It still makes billable model calls.

```yaml
name: Code Hawk weekly review
on:
  schedule:
    - cron: '0 22 * * 0'
  workflow_dispatch:
    inputs:
      area:
        description: 'Area filename without .md'
        type: string
        default: ''
      dry_run:
        description: 'Log results without filing issues'
        type: boolean
        default: true
permissions:
  contents: read
  issues: read
concurrency:
  group: codehawk-weekly
  cancel-in-progress: false
jobs:
  review:
    if: vars.WEEKLY_REVIEW_ENABLED == 'true'
    permissions:
      contents: read
      issues: read
      id-token: write
    uses: bts-io/codehawk/.github/workflows/weekly-review.yml@<sha> # codehawk <version>
    with:
      area: ${{ inputs.area || '' }}
      dry_run: ${{ inputs.dry_run || false }}
      context_tokens: ${{ vars.REVIEW_WEEKLY_CONTEXT_TOKENS }}
    secrets:
      # Forward the secret your settings file uses, for example:
      CODEHAWK_OPENAI_API_KEY: ${{ secrets.CODEHAWK_OPENAI_API_KEY }}
```

Forward the provider secrets used by your weekly routes in `.github/codehawk.json`, including the independent checker and any fallbacks. The accepted names are `CODEHAWK_OPENAI_API_KEY`, `CODEHAWK_ANTHROPIC_API_KEY`, `CODEHAWK_GOOGLE_API_KEY` and `CODEHAWK_GATEWAY_TOKEN`.

If `weekly.auto_fix_severities` is set, filed issues of those severities also get the configured fix label. Run fixes from a caller you control. See [verified fixes](fix-issues.md) for label-event handling.

For your own App, add `app_id` under `with` and forward `CODEHAWK_PRIVATE_KEY` under `secrets`. See the [self-hosted App lines](github-app.md#self-hosted-app). The hosted App needs neither.
