# Variables and secrets

Add settings under **Settings → Secrets and variables → Actions** in the caller repository, or use organization settings scoped to the caller. Use variables for IDs and switches, and secrets for keys and tokens. Keep the App private key, provider keys, and deployment credentials out of workflows, examples, JSON, and test data.

## App and model credentials

| Kind | Name | Jobs |
| --- | --- | --- |
| Variable | `CODEHAWK_APP_ID` | Self-hosted opt-in only, passed as the `app_id` workflow input with your own key. |
| Secret | `CODEHAWK_PRIVATE_KEY` | Self-hosted opt-in only. The hosted App needs no caller key or App ID. |
| Workflow input | `token_worker_url` | Empty for the hosted Worker, or another HTTPS token Worker base URL. |
| Secret | `CODEHAWK_OPENAI_API_KEY`, `CODEHAWK_ANTHROPIC_API_KEY`, `CODEHAWK_GOOGLE_API_KEY`, `CODEHAWK_GATEWAY_TOKEN` | PR review and reply, weekly review (including dry run), fix generation, and browser flows. Forward the names used by the job's routes. |

Install the CodeHawk App and grant `id-token: write` to token-minting jobs and reusable workflow callers. See [your own App](github-app.md#self-hosted-app) for the optional `app_id` and `CODEHAWK_PRIVATE_KEY` pair.

Forward each provider secret by name under `secrets:` in a reusable workflow caller. For composite actions, use `openai-api-key`, `anthropic-api-key`, `google-api-key` or `gateway-token` under `with:`.

`GITHUB_TOKEN` in a composite action comes from its `github-token` input, not a repository secret you need to create. See [job permissions](permissions.md) for which token to pass.

## Numbered credential slots

Routes with an explicit `credential` select `CODEHAWK_CREDENTIAL_1` through `CODEHAWK_CREDENTIAL_8`. Forward only the slots the job uses. Composite actions take them as `credential-1` through `credential-8`. Keep model credentials out of fix publication and the scan.

## Switches and overrides by job

| Job | Example caller variables |
| --- | --- |
| PR scan | Use `review_drafts` and `runs_on` as workflow inputs. |
| PR review/reply | `PR_REVIEW_ENABLED=true`. |
| Weekly review | `WEEKLY_REVIEW_ENABLED=true`, optional `REVIEW_WEEKLY_CONTEXT_TOKENS`. |
| Verified fixes | `FIX_ISSUES_ENABLED=true`. Provide a trusted digest-pinned test image and configure `fix_issues.test_commands` before enabling the workflow. |
| Browser flows | The caller's opt-in PR label, a trusted digest-pinned application image and startup command, `CODEHAWK_S3_ENDPOINT` and `CODEHAWK_S3_BUCKET` as variables, `CODEHAWK_S3_ACCESS_KEY_ID` and `CODEHAWK_S3_SECRET_ACCESS_KEY` as secrets, and optionally `CODEHAWK_S3_REGION` (default `auto`). Map them to the [action inputs](workflow-inputs.md#browser-flows-action). |

Set models, reasoning settings, fallbacks and optional caps in `.github/codehawk.json` on the default branch.

The `*_ENABLED` switches in the examples are caller-side `if` conditions. Setting them by itself does not install a workflow. Browser fixtures must use only seeded users and a throwaway database. There is no user login or database setting for the product site.
