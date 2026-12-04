# Getting started

Install the App, choose a model, add one model key, and merge the setup pull request. Code Hawk runs in the GitHub Actions workflows in your repository. The [setup page](https://codehawk.app/setup/) walks you through the same four steps as a checklist.

## 1. Install the App

Open [CodeHawk App](https://github.com/apps/codehawk-app/installations/new) and select a repository with a default branch and GitHub Actions enabled. When the install finishes, GitHub brings you back to the setup page. If your organisation restricts App installs, GitHub sends the request to an owner instead. Once they approve it, open the setup page and sign in to continue. See the [App permissions](github-app.md#frozen-permissions-and-events) for what the installation grants.

The App then opens **Set up Code Hawk** in each repository you selected. It adds `.github/workflows/codehawk.yml` for scans, review, replies and settings commands, plus `.github/codehawk.json` for model settings.

## 2. Choose a model

On the setup page, sign in with GitHub, choose the repository, and pick a provider and model. Saving adds your choice to the setup pull request. See [the setup page guide](setup-page.md) for job overrides and spend caps.

You can edit the file in the pull request instead. Replace `your-model-id` with a model available to your account and set `provider` to match. Keep the starter caps or change them before merging.

```json
{ "provider": "openai", "model": "your-model-id" }
```

The [settings reference](configuration.md#models-and-spend-caps) covers compatible endpoints, Cloudflare AI Gateway and different models per job.

## 3. Add one model key

The setup page names the secret for your provider and links to the page where you add it. You can also go to **Settings → Secrets and variables → Actions → New repository secret** in your GitHub repository. The generated workflow forwards these names automatically. Keep the key out of `.github/codehawk.json`.

| Provider | Actions secret |
| --- | --- |
| OpenAI | `CODEHAWK_OPENAI_API_KEY` |
| Anthropic | `CODEHAWK_ANTHROPIC_API_KEY` |
| Google | `CODEHAWK_GOOGLE_API_KEY` |
| OpenAI-compatible endpoint or Cloudflare AI Gateway | `CODEHAWK_GATEWAY_TOKEN` |

The static scan runs without a key, so you can add it before or after merging.

## 4. Merge and open a pull request

Review and merge **Set up Code Hawk** into the default branch. If GitHub blocked the App from adding a workflow, copy the workflow from the pull request description into `.github/workflows/codehawk.yml` before merging. See [setup pull request troubleshooting](repository-setup.md#setup-pull-request-on-installation) if the pull request is missing.

Open a non-draft pull request from a branch in the same repository. Check the **Actions** tab for the static scan and model review, then open the pull request to see the review posted by CodeHawk App. If the review reports an invalid key or model, follow the setup message or the [troubleshooting guide](troubleshooting.md).

## Change settings or add jobs

Propose changes to the default-branch settings in a pull request, with a [settings command](settings-commands.md), or from the [setup page](setup-page.md). Those changes apply after merge. Automatic setup sets caps of 1 USD per review and 0.10 USD per reply. See [costs and caps](costs-and-caps.md) for the other jobs and how to remove a cap.

Enable [weekly review](weekly-review.md), [verified fixes](fix-issues.md), [requested fixes](fix-requests.md), or browser flows against a [preview deployment](preview-browser-flows.md) or [container](container-browser-flows.md) when you need them. The [Worker privacy note](token-worker.md#privacy) explains what the hosted token service retains. Follow [manual repository setup](repository-setup.md#manual-setup) to pin your own callers or run with your own App.

To file weekly findings, [set up a second model to check them](weekly-review.md#a-second-model-checks-each-finding).
