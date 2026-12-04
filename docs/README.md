# Code Hawk documentation

These Markdown files are the canonical source for the [documentation site](https://codehawk.app/docs/). Edit them here. The standalone Astro package under `site/` generates its Starlight collection from the routes in `site/scripts/docs-map.mjs`.

- **Start here:** [Overview](overview.md), [getting started](getting-started.md), [GitHub App](github-app.md), [setup page](setup-page.md), [advanced repository setup](repository-setup.md).
- **Workflows:** [PR scan](pr-scan.md), [PR review](pr-review.md), [replies and re-reviews](reviews-and-replies.md), [weekly review](weekly-review.md), [verified issue fixes](fix-issues.md), [requested fixes](fix-requests.md), [settings commands](settings-commands.md), [browser flows](browser-flows.md), [preview mode](preview-browser-flows.md), [container mode](container-browser-flows.md).
- **Reference:** [Configuration](configuration.md), [workflow inputs](workflow-inputs.md), [variables and secrets](environment.md), [models and costs](costs-and-caps.md), [pinning and upgrades](pinning-and-development.md), [troubleshooting](troubleshooting.md), [development](development.md).
- **Security:** [Trust model](trust-model.md), [permissions](permissions.md), [token Worker](token-worker.md), [model output](model-output.md), [browser flow security](browser-flow-security.md).

Start each guide with its `# Title`, then use `##` for sections. Link to the source filenames so links work in the repository and the site. The source and tests remain the final authority when a guide and the implementation disagree. Update the applicable guide in the same change as user-facing behavior, inputs, defaults, permissions, or trust boundaries.
