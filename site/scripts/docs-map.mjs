// A single route list drives both the generated collection and the Starlight sidebar.
export const sections = [
  ["Start here", [
    ["docs", "overview.md", "Overview", "The five Code Hawk jobs and how they fit into GitHub Actions."],
    ["docs/getting-started", "getting-started.md", "Getting started", "Install the App, choose a model, add one model key, and merge the setup pull request."],
    ["docs/getting-started/github-app", "github-app.md", "GitHub App", "Install the App and see the permissions it needs."],
    ["docs/getting-started/setup-page", "setup-page.md", "Setup page", "Choose models and spend caps for an installed repository."],
    ["docs/getting-started/repository-setup", "repository-setup.md", "Advanced repository setup", "Add pinned caller workflows by hand or use your own App."],
  ]],
  ["Workflows and actions", [
    ["docs/workflows/pr-scan", "pr-scan.md", "PR scan", "Run static analysis, secret detection, workflow checks, and dependency scanning without model calls."],
    ["docs/workflows/pr-review", "pr-review.md", "PR review", "Review added lines, post actionable findings, and keep one pull request summary up to date."],
    ["docs/workflows/replies-and-rereviews", "reviews-and-replies.md", "Replies and re-reviews", "Use suggested fixes, reply to review threads, and understand how later pushes are reviewed."],
    ["docs/workflows/weekly-review", "weekly-review.md", "Weekly review", "Rotate through repository areas, confirm findings, and file verified issues."],
    ["docs/workflows/fix-issues", "fix-issues.md", "Verified issue fixes", "Turn labelled issues into a draft pull request backed by failing-first tests."],
    ["docs/workflows/fix-requests", "fix-requests.md", "Requested fixes", "Request a failing-first draft fix from a current review finding or failed GitHub Actions job."],
    ["docs/workflows/settings-commands", "settings-commands.md", "Settings commands", "Change the provider, models and spend caps with a comment that opens a settings pull request."],
    ["docs/workflows/browser-flows", "browser-flows.md", "Browser flows", "Run plain-language tests against a seeded app and link to private recordings."],
    ["docs/workflows/browser-flows/preview", "preview-browser-flows.md", "Preview deployments", "Run browser flows against a trusted PR preview deployment."],
    ["docs/workflows/browser-flows/container", "container-browser-flows.md", "Container setup", "Build digest-pinned images and run browser flows without a preview deployment."],
  ]],
  ["Reference", [
    ["docs/reference/config", "configuration.md", "Configuration", "Every repository configuration key, type, default, and supported override."],
    ["docs/reference/workflow-inputs", "workflow-inputs.md", "Workflow and action inputs", "Inputs and defaults for the reusable GitHub workflows and composite actions."],
    ["docs/reference/environment", "environment.md", "Variables and secrets", "Required repository variables, credentials, and switches grouped by job."],
    ["docs/reference/models-and-costs", "costs-and-caps.md", "Models and costs", "Choosing models, usage accounting, and spend caps by job."],
    ["docs/reference/pinning-and-upgrades", "pinning-and-development.md", "Pinning and upgrades", "Pin callers to immutable releases and update internal action pins in two commits."],
    ["docs/reference/troubleshooting", "troubleshooting.md", "Troubleshooting", "Diagnose skipped jobs, missing credentials, spend limits, and rejected configuration."],
    ["docs/reference/development", "development.md", "Development", "Develop the bot and docs with Node 24 and Bun, and run local tests and dry runs."],
  ]],
  ["Security", [
    ["docs/security/trust-model", "trust-model.md", "Trust model", "Understand trusted base configuration, fork guards, and where untrusted code runs."],
    ["docs/security/permissions", "permissions.md", "Permissions", "GitHub workflow and App token permissions, separated by job."],
    ["docs/security/token-worker", "token-worker.md", "Token Worker", "Exchange GitHub Actions OIDC tokens for repository tokens with requested permissions."],
    ["docs/security/model-output", "model-output.md", "Model output", "How findings, suggestions, replies, and verified patches are validated before publishing."],
    ["docs/security/browser-flows", "browser-flow-security.md", "Browser flow security", "Keep test users, seeded databases, runner access, and recordings isolated."],
  ]],
].map(([label, entries]) => ({
  label,
  pages: entries.map(([slug, source, label, description]) => ({ slug, source, label, description })),
}));

export const pages = sections.flatMap(({ pages }) => pages);

const routes = new Map(pages.map(({ slug, source }) => [source, `/${slug}/`]));
routes.set("README.md", "/docs/");

// Keep repository-relative Markdown links useful on the forge. Rewrite them only in
// the rendered site, not in the generated Markdown or the authored docs.
export function remarkGuideLinks() {
  return (tree) => {
    function visit(node) {
      if ((node.type === "link" || node.type === "definition") && node.url) {
        const match = /^(?:\.\/)?([\w-]+\.md)([?#].*)?$/.exec(node.url);
        if (match) {
          const route = routes.get(match[1]);
          if (!route) throw new Error(`No site route for documentation link ${node.url}`);
          node.url = route + (match[2] || "");
        }
      }
      node.children?.forEach(visit);
    }
    visit(tree);
  };
}

// Starlight tables can scroll horizontally at narrow widths. Give keyboard
// users a focus target for that scroll without changing the canonical Markdown.
const textOf = (node) => node.type === "text" ? node.value : (node.children ?? []).map(textOf).join("");
const elements = (node, tagName) => node.type === "element" && node.tagName === tagName ? [node] : (node.children ?? []).flatMap((child) => elements(child, tagName));

// Tables can scroll sideways, so they get keyboard focus. Each cell also carries its column heading, which the
// phone layout shows as a label when a row becomes a stacked card.
export function rehypeFocusableTables() {
  return (tree) => {
    for (const table of elements(tree, "table")) {
      table.properties.tabIndex = 0;
      const headings = elements(table, "th").map((th) => textOf(th).replace(/\s+/g, " ").trim());
      for (const tr of elements(table, "tr")) {
        tr.children.filter((cell) => cell.type === "element" && cell.tagName === "td").forEach((td, index) => {
          if (headings[index]) td.properties.dataLabel = headings[index];
        });
      }
    }
  };
}
