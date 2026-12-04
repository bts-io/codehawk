<p align="center">
  <img alt="Code Hawk" src="assets/horizontal-light.png#gh-light-mode-only" width="420">
  <img alt="Code Hawk" src="assets/horizontal-dark.png#gh-dark-mode-only" width="420">
</p>

<p align="center">
  Pull request reviews, security scans, verified fixes and browser checks for GitHub, run in your own Actions with your own model key.
</p>

<p align="center">
  <img alt="Licence GPL-3.0-or-later" src="https://img.shields.io/badge/licence-GPL--3.0--or--later-E3150D?style=flat-square">
  <img alt="OpenAI, Anthropic, Google and compatible endpoints" src="https://img.shields.io/badge/models-OpenAI%20%C2%B7%20Anthropic%20%C2%B7%20Google-1F2937?style=flat-square">
  <a href="https://github.com/bts-io/codehawk/releases"><img alt="Release" src="https://img.shields.io/github/v/release/bts-io/codehawk?style=flat-square"></a>
  <a href="https://codehawk.app/docs/"><img alt="Docs" src="https://img.shields.io/badge/docs-codehawk.app-E3150D?style=flat-square&labelColor=17151A"></a>
</p>

<p align="center">
  <a href="https://github.com/apps/codehawk-app/installations/new"><img alt="Install the GitHub App" src="https://img.shields.io/badge/Install%20the%20GitHub%20App-1F2937?style=for-the-badge&logo=github&logoColor=white" height="40"></a>
</p>

## What it does

Code Hawk runs as reusable workflows in your repository's GitHub Actions. Each job does one thing, and the GitHub App posts the result with scoped permissions.

| Job | What you get |
| --- | --- |
| [PR scan](https://codehawk.app/docs/workflows/pr-scan/) | Static and dependency findings from Semgrep CE, Gitleaks, zizmor and OSV-Scanner. No model calls. |
| [PR review](https://codehawk.app/docs/workflows/pr-review/) | Findings on the added lines, a summary that stays current, and answers when you reply to a finding. |
| [Verified fixes](https://codehawk.app/docs/workflows/fix-requests/) | Draft pull requests for labelled issues or a maintainer's `@codehawk-app fix`, with a test that failed before the fix and passes after it. |
| [Browser flows](https://codehawk.app/docs/workflows/browser-flows/) | Recorded flows against your app in a container, with a result, video and diagnosis for each flow. |
| [Weekly review](https://codehawk.app/docs/workflows/weekly-review/) | Rotating audits of one area at a time. A second, different model confirms each finding before it is filed. |

```mermaid
flowchart TB
  pr["Pull request or schedule"] --> wf["Code Hawk jobs in your Actions"]
  wf -->|"your model key"| llm["OpenAI, Anthropic, Google or compatible"]
  wf -->|"short-lived app token"| out["Comments, findings, draft fixes"]
```

Code Hawk never uses `pull_request_target`, never approves and never merges. Model review reads the trusted base settings and does not run pull request code. Static scanners get no posting credentials, model-written fixes are tested apart from publication, and repository code runs in secret-free containers. Forks and missing secrets take the skip or log-only path. See the [trust model](https://codehawk.app/docs/security/trust-model/).

## Screenshots

<details open><summary>Pull request review summary</summary>

One summary per pull request, kept current on every push, with each finding, its severity and the spend.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/pr-review-summary-dark.png">
  <img alt="Pull request review summary" src="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/pr-review-summary-light.png" width="720">
</picture>

</details>

<details><summary>Security finding on a changed line</summary>

Findings sit on the added line that causes them, with a reply hint to dismiss them for good.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/pr-review-thread-dark.png">
  <img alt="Security finding on a changed line" src="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/pr-review-thread-light.png" width="720">
</picture>

</details>

<details><summary>Fix request from a review thread</summary>

A maintainer replies with a fix request and Code Hawk opens a draft pull request.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/fix-request-dark.png">
  <img alt="Fix request from a review thread" src="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/fix-request-light.png" width="720">
</picture>

</details>

<details><summary>Verified fix pull request</summary>

The draft names the finding, the test that failed before the fix and passed after it, and the spend.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/verified-fix-dark.png">
  <img alt="Verified fix pull request" src="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/verified-fix-light.png" width="720">
</picture>

</details>

<details><summary>Browser flows on a pull request</summary>

Recorded flows against a seeded copy of the app, with the facts it saw and a diagnosis tied to the code.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/browser-flows-dark.png">
  <img alt="Browser flows on a pull request" src="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/browser-flows-light.png" width="720">
</picture>

</details>

<details><summary>Weekly area review</summary>

Each weekly finding is checked by a second, different model before anything is filed.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/weekly-review-dark.png">
  <img alt="Weekly area review" src="https://gist.githubusercontent.com/h1n054ur/55c3c29b8adcea1a9d687595a26afed9/raw/weekly-review-light.png" width="720">
</picture>

</details>

## Quick start

1. [Install the GitHub App](https://github.com/apps/codehawk-app/installations/new) and pick a repository. GitHub brings you back to the [setup page](https://codehawk.app/setup/).
2. Choose a provider and model there, or edit `.github/codehawk.json` in the **Set up Code Hawk** pull request. Each job can use its own model profile, with fallbacks and a spend cap. That pull request also adds the pinned caller workflow.
3. Add [one model key as an Actions secret](https://codehawk.app/docs/getting-started/#3-add-one-model-key). The static scan runs without one.
4. Merge the setup pull request, then open a pull request from a branch in the same repository.

The reusable workflows use the hosted token Worker by default. Set `token_worker_url` for your own Worker, or pass `app_id` and the `CODEHAWK_PRIVATE_KEY` secret to use [your own GitHub App](https://codehawk.app/docs/getting-started/github-app/). Model jobs have optional spend caps, see [models and costs](https://codehawk.app/docs/reference/models-and-costs/).

## Docs

Full documentation is at [https://codehawk.app/docs/](https://codehawk.app/docs/), written from [`docs/`](docs/).

- Start here: [Getting started](https://codehawk.app/docs/getting-started/), [The GitHub App](https://codehawk.app/docs/getting-started/github-app/), [Setup page](https://codehawk.app/docs/getting-started/setup-page/), [Repository setup](https://codehawk.app/docs/getting-started/repository-setup/)
- Jobs: [PR scan](https://codehawk.app/docs/workflows/pr-scan/), [PR review](https://codehawk.app/docs/workflows/pr-review/), [Replies and re-reviews](https://codehawk.app/docs/workflows/replies-and-rereviews/), [Fix requests](https://codehawk.app/docs/workflows/fix-requests/), [Fix issues](https://codehawk.app/docs/workflows/fix-issues/), [Browser flows](https://codehawk.app/docs/workflows/browser-flows/), [Weekly review](https://codehawk.app/docs/workflows/weekly-review/), [Settings commands](https://codehawk.app/docs/workflows/settings-commands/)
- Security: [Trust model](https://codehawk.app/docs/security/trust-model/), [Permissions](https://codehawk.app/docs/security/permissions/), [Model output](https://codehawk.app/docs/security/model-output/), [Browser flows](https://codehawk.app/docs/security/browser-flows/), [Token Worker](https://codehawk.app/docs/security/token-worker/)
- Reference: [Configuration](https://codehawk.app/docs/reference/config/), [Models and costs](https://codehawk.app/docs/reference/models-and-costs/), [Workflow inputs](https://codehawk.app/docs/reference/workflow-inputs/), [Pinning and upgrades](https://codehawk.app/docs/reference/pinning-and-upgrades/), [Troubleshooting](https://codehawk.app/docs/reference/troubleshooting/), [Development](https://codehawk.app/docs/reference/development/)

## Repository layout

| Folder | What it is |
| --- | --- |
| `.github/workflows/` | the reusable workflows your caller workflow pins |
| `actions/` | the composite actions those workflows run |
| `packages/action/` | the job code, bundled into `packages/action/dist/` |
| `packages/worker/` | the token Worker and the setup page API on Cloudflare Workers |
| `packages/shared/` | settings schema and helpers shared by the action and the Worker |
| `docs/` | the guides, published at [codehawk.app/docs](https://codehawk.app/docs/) |
| `site/` | the codehawk.app landing page, setup page and docs site |
| `assets/` | the brand: logo, icons and banners |

## Contributing, security and licence

- Contributing: see [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).
- Security reports: see [SECURITY.md](SECURITY.md).
- Changes in each release: see [CHANGELOG.md](CHANGELOG.md).
- Licence: GPL-3.0-or-later, see [LICENSE](LICENSE) and [NOTICE](NOTICE).
