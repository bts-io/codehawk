# Advanced repository setup

Use this guide to add caller workflows by hand or run Code Hawk with [your own GitHub App](github-app.md#self-hosted-app). For a new hosted installation, follow the [getting started guide](getting-started.md).

## Setup pull request on installation

Installing the App or adding repositories queues a `Set up Code Hawk` pull request on branch `codehawk/setup`. It adds `.github/workflows/codehawk.yml` with scan, review, reply, settings command and fix request jobs pinned to the highest configured release, plus `.github/codehawk.json` with starter provider, model and spend caps. Existing settings, open setup pull requests and setup branches with commits of their own are left alone. A setup branch left behind by a merged pull request is replaced. The fix request job stays off until the repository sets the `CODEHAWK_TEST_IMAGE` Actions variable to an image pinned by `@sha256:` and adds `fix_issues.test_commands`, see [fix requests](fix-requests.md). Large installs take about an hour per 60 repositories, plus discovery time, retries and work for other installations. The hourly sweep recovers repositories missed by webhooks.

The App commits on top of whatever the open `codehawk/setup` branch already holds. Since the App opens the pull request, the person who requested the change can approve it. Repositories that need a second reviewer should use CODEOWNERS or branch protection.

Follow the [installation guide](getting-started.md#2-choose-a-model) to choose a model, add the key and merge the pull request. The generated workflow forwards the standard provider secrets.

The starter caps are 1 USD per review and 0.10 USD per reply. Set a cap to `null` to remove it. While the first settings file is pending, its PR review passes with a notice and makes no model call. If GitHub refuses a workflow write, the pull request adds only settings and includes the complete workflow to copy to `.github/workflows/codehawk.yml` yourself.

To request a fresh setup pull request, close the old one, delete `codehawk/setup`, and remove and re-add the repository after the 24 hour cooldown. Remove the existing settings file too if you intend to start over. The hourly sweep does not repeat repositories with recorded outcomes. Archived, disabled, forked, empty or inaccessible repositories are skipped. Setup waits while the Worker is paused or has no configured release. See [troubleshooting](troubleshooting.md).

## Manual setup

Copy the desired YAML into `.github/workflows/`. Called workflows do not read the caller's variables by themselves. Pass inputs explicitly and forward only the named secrets the job needs, never all caller secrets.

Replace `<sha>` in each `uses:` line with the full commit of your chosen Code Hawk [release](pinning-and-development.md), and use the same commit in every caller. Use a commit that is available in the GitHub source repository.

With your own App, add `app_id` and forward `CODEHAWK_PRIVATE_KEY` for each job that mints a token. With the hosted App, install [CodeHawk App](github-app.md) on the caller repository and grant the calling job `id-token: write`. Model jobs also need [settings and a matching key](getting-started.md#3-add-one-model-key).

## PR scan caller

Save as `.github/workflows/pr-scan.yml`. Set `branches` to your target branch if it is not `main`. The scan uses no model credentials.

```yaml
name: PR scan

on:
  pull_request:
    branches: [main]
    types: [opened, synchronize, reopened, ready_for_review]

concurrency:
  group: ${{ github.workflow }}-pr-${{ github.event.pull_request.number }}
  cancel-in-progress: true

permissions: {}

jobs:
  scan:
    if: ${{ !github.event.pull_request.draft }}
    permissions:
      contents: read
      id-token: write
    uses: bts-io/codehawk/.github/workflows/pr-scan.yml@<sha> # codehawk <version>
```

## PR review caller

Save as `.github/workflows/pr-review.yml` and set the `PR_REVIEW_ENABLED` repository variable to `true`. Add [the reply caller](reviews-and-replies.md#reply-caller) separately if you need it.

```yaml
name: PR review

on:
  pull_request:
    branches: [main]
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read

concurrency:
  group: pr-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    if: >-
      vars.PR_REVIEW_ENABLED == 'true' && !github.event.pull_request.draft &&
      github.event.pull_request.user.type != 'Bot' &&
      !endsWith(github.event.pull_request.user.login, '[bot]')
    permissions:
      contents: read
      pull-requests: read
      id-token: write
    uses: bts-io/codehawk/.github/workflows/pr-review.yml@<sha> # codehawk <version>
    secrets:
      # Forward the secret your settings file uses, for example:
      CODEHAWK_OPENAI_API_KEY: ${{ secrets.CODEHAWK_OPENAI_API_KEY }}
```

The calling job grants `contents: read`, `pull-requests: read` and `id-token: write` because a called workflow can only lower its caller permissions. Forward the provider secrets used by your primary and fallback routes. The accepted names are `CODEHAWK_OPENAI_API_KEY`, `CODEHAWK_ANTHROPIC_API_KEY`, `CODEHAWK_GOOGLE_API_KEY` and `CODEHAWK_GATEWAY_TOKEN`.

## Repository config

Save JSON at `.github/codehawk.json` on the default branch. Provider, model and caps are read only from that branch, even when reviewing another branch. A PR editing the file receives a note that new settings apply after merge. Branch writers can still change caller inputs and pins on `pull_request` events. Protect workflow files with CODEOWNERS and rulesets. See the [trust model](trust-model.md). Other sections keep their existing source. Empty caller overrides preserve the file settings. No cap applies unless you set one.

```json
{
  "provider": "openai",
  "model": "your-model-id",
  "caps": { "pr_review": 1 },
  "pr_review": { "base_branches": ["main"], "skip_paths": ["src/generated/**"] }
}
```

See the [complete configuration reference](configuration.md), [workflow inputs](workflow-inputs.md), and the separate callers for [weekly review](weekly-review.md), [issue fixes](fix-issues.md), and [browser flows](browser-flows.md).

For your own App, add `app_id` under `with` and forward `CODEHAWK_PRIVATE_KEY` under `secrets`. See the [self-hosted App lines](github-app.md#self-hosted-app). The hosted App needs neither.
## Setup page

See [Change settings from the setup page](setup-page.md).

## Settings command caller

[Settings commands](settings-commands.md) let repository writers open a settings pull request from a comment. The caller grants only `id-token: write`.

```yaml
name: Code Hawk settings

on:
  issue_comment: # zizmor: ignore[dangerous-triggers] comment jobs check write access and never check out pull request code
    types: [created]

permissions: {}

jobs:
  settings:
    permissions:
      id-token: write
    uses: bts-io/codehawk/.github/workflows/settings-command.yml@<sha> # codehawk <version>
```
