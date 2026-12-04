import { serializeSettings } from "../../shared/src/settings-file";
import { WorkflowRepository } from "./schemas";
export const SETUP_WORKFLOW_PATH = ".github/workflows/codehawk.yml";
export const SETUP_COMMIT_MESSAGE = "chore(codehawk): add the Code Hawk workflow and settings";
export const SETUP_SETTINGS_ONLY_COMMIT_MESSAGE = "chore(codehawk): add the Code Hawk settings";
export type Release = { tag: string; sha: string };
export function currentRelease(releases: Record<string, string>): Release | null {
  const tags = Object.keys(releases).filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
  tags.sort((a, b) => {
    const x = a.slice(1).split(".").map(BigInt), y = b.slice(1).split(".").map(BigInt);
    for (let i = 0; i < 3; i++) { if (x[i]! > y[i]!) return -1; if (x[i]! < y[i]!) return 1; }
    return a.localeCompare(b);
  });
  return tags[0] ? { tag: tags[0], sha: releases[tags[0]]! } : null;
}
export function callerWorkflow({ workflowRepository, release }: { workflowRepository: string; release: Release }): string {
  if (!WorkflowRepository.safeParse(workflowRepository).success || !/^v\d+\.\d+\.\d+$/.test(release.tag) || !/^[0-9a-f]{40}$/.test(release.sha)) throw new Error("Invalid setup release");
  return `# Added by the Code Hawk setup pull request. Edit it like any other workflow.
# Provider, model and spend caps live in .github/codehawk.json on the default branch.
# Keys are Actions secrets: CODEHAWK_OPENAI_API_KEY, CODEHAWK_ANTHROPIC_API_KEY, CODEHAWK_GOOGLE_API_KEY or CODEHAWK_GATEWAY_TOKEN.
name: Code Hawk

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review_comment:
    types: [created]
  issue_comment: # zizmor: ignore[dangerous-triggers] comment jobs check write access and never check out pull request code
    types: [created]

permissions: {}

jobs:
  scan:
    if: github.event_name == 'pull_request' && !github.event.pull_request.draft
    concurrency:
      group: codehawk-scan-\${{ github.event.pull_request.number }}
      cancel-in-progress: true
    permissions:
      contents: read
      id-token: write
    uses: ${workflowRepository}/.github/workflows/pr-scan.yml@${release.sha} # codehawk ${release.tag}

  review:
    if: github.event_name == 'pull_request'
    concurrency:
      group: codehawk-review-\${{ github.event.pull_request.number }}
      cancel-in-progress: true
    permissions:
      contents: read
      pull-requests: read
      id-token: write
    uses: ${workflowRepository}/.github/workflows/pr-review.yml@${release.sha} # codehawk ${release.tag}
    secrets:
      CODEHAWK_OPENAI_API_KEY: \${{ secrets.CODEHAWK_OPENAI_API_KEY }}
      CODEHAWK_ANTHROPIC_API_KEY: \${{ secrets.CODEHAWK_ANTHROPIC_API_KEY }}
      CODEHAWK_GOOGLE_API_KEY: \${{ secrets.CODEHAWK_GOOGLE_API_KEY }}
      CODEHAWK_GATEWAY_TOKEN: \${{ secrets.CODEHAWK_GATEWAY_TOKEN }}

  reply:
    if: github.event_name == 'pull_request_review_comment' || (github.event_name == 'issue_comment' && github.event.issue.pull_request)
    permissions:
      contents: read
      pull-requests: read
      id-token: write
    uses: ${workflowRepository}/.github/workflows/pr-review.yml@${release.sha} # codehawk ${release.tag}
    secrets:
      CODEHAWK_OPENAI_API_KEY: \${{ secrets.CODEHAWK_OPENAI_API_KEY }}
      CODEHAWK_ANTHROPIC_API_KEY: \${{ secrets.CODEHAWK_ANTHROPIC_API_KEY }}
      CODEHAWK_GOOGLE_API_KEY: \${{ secrets.CODEHAWK_GOOGLE_API_KEY }}
      CODEHAWK_GATEWAY_TOKEN: \${{ secrets.CODEHAWK_GATEWAY_TOKEN }}

  settings:
    if: github.event_name == 'issue_comment'
    permissions:
      id-token: write
    uses: ${workflowRepository}/.github/workflows/settings-command.yml@${release.sha} # codehawk ${release.tag}

  # Fix requests run once the repository sets CODEHAWK_TEST_IMAGE and fix_issues.test_commands.
  fix:
    if: >-
      vars.CODEHAWK_TEST_IMAGE != '' && github.event.comment.user.type != 'Bot' &&
      (github.event_name == 'pull_request_review_comment' || (github.event_name == 'issue_comment' && github.event.issue.pull_request))
    permissions:
      contents: read
      pull-requests: read
      issues: read
      checks: read
      actions: read
      id-token: write
    uses: ${workflowRepository}/.github/workflows/fix-request.yml@${release.sha} # codehawk ${release.tag}
    with:
      bot_login: codehawk-app[bot]
      test_image: \${{ vars.CODEHAWK_TEST_IMAGE }}
    secrets:
      CODEHAWK_OPENAI_API_KEY: \${{ secrets.CODEHAWK_OPENAI_API_KEY }}
      CODEHAWK_ANTHROPIC_API_KEY: \${{ secrets.CODEHAWK_ANTHROPIC_API_KEY }}
      CODEHAWK_GOOGLE_API_KEY: \${{ secrets.CODEHAWK_GOOGLE_API_KEY }}
      CODEHAWK_GATEWAY_TOKEN: \${{ secrets.CODEHAWK_GATEWAY_TOKEN }}
`;
}
export function starterSettings(): string {
  return serializeSettings({
    _comment: "Code Hawk settings. Pick openai, anthropic, google or cloudflare and a model, add the matching key secret, then merge. Other OpenAI-compatible endpoints: edit the file by hand, see docs/configuration.md. Reference: https://codehawk.app/docs/reference/config/",
    provider: "openai", model: "your-model-id", caps: { pr_review: 1, pr_reply: 0.1 },
  });
}
export function setupBody({ variant, release, workflow }: { variant: "included" | "settings_only"; release: Release; workflow: string }): string {
  const included = variant === "included";
  const intro = included ? `Code Hawk is installed on this repository. This pull request adds what it needs to run:

- \`.github/workflows/codehawk.yml\` runs the PR scan, the PR review, review replies, settings commands and fix requests from Code Hawk ${release.tag}.
- \`.github/codehawk.json\` holds the provider, the model and the spend caps.` : `Code Hawk is installed on this repository. GitHub did not let the Code Hawk App add a workflow file to this repository, so this pull request adds only \`.github/codehawk.json\`, which holds the provider, the model and the spend caps.

Add the workflow yourself as \`.github/workflows/codehawk.yml\`, in this pull request or after it:

\`\`\`yaml
${workflow}\`\`\``;
  return `${intro}

## Three steps

1. **Pick a provider and model.** Edit \`.github/codehawk.json\` in this pull request. Set \`provider\` to \`openai\`, \`anthropic\`, \`google\` or \`cloudflare\`, and replace \`your-model-id\` with a model your key can use. Other OpenAI-compatible endpoints: edit the file by hand, see docs/configuration.md.
2. **Add the key secret.** In **Settings**, **Secrets and variables**, **Actions**, add a repository or organisation secret named for your provider: \`CODEHAWK_OPENAI_API_KEY\`, \`CODEHAWK_ANTHROPIC_API_KEY\`, \`CODEHAWK_GOOGLE_API_KEY\`, or \`CODEHAWK_GATEWAY_TOKEN\` for an OpenAI-compatible endpoint or Cloudflare AI Gateway. Never put a key in the settings file.
3. **Merge.** ${included ? "" : "Add the workflow file above, then merge. "}Settings are read from the default branch, so reviews start with the next pull request after this one is merged.

## Spend caps

The settings file starts with a cap of 1 USD per PR review and 0.10 USD per reply. Change \`caps\` in the file, or set a cap to \`null\` to remove it.
${included ? "\nUntil this pull request is merged, the Code Hawk review on it passes with a notice instead of reviewing.\n" : ""}
## Fix requests (optional)

To let people ask \`@codehawk-app fix\` on a finding, add the test commands Code Hawk may run as \`fix_issues.test_commands\` in the settings file, and set the Actions variable \`CODEHAWK_TEST_IMAGE\` to a container image pinned by \`@sha256:\`. Until both are set, fix requests stay off. See https://codehawk.app/docs/workflows/fix-requests/.

## Weekly review (optional)

Weekly review needs a second model to file findings. Choose it under [\`jobs.weekly_confirm\`](https://codehawk.app/docs/reference/config/) in \`.github/codehawk.json\`.

Settings reference: https://codehawk.app/docs/reference/config/
`;
}
