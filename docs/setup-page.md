# Change settings from the setup page

GitHub opens the setup page after you install the App. You can also open the [Code Hawk setup page](https://codehawk.app/setup/) at any time. It shows the four setup steps as a checklist: install the App, choose a model, add the key, and merge the setup pull request.

1. Sign in with GitHub. You need write access to a repository where the App is installed. If only one repository qualifies, the page selects it.
2. Choose the repository, provider, model and any job overrides or spend caps. The key step names the matching Actions secret, offers to copy it, and links to the repository's new secret page on GitHub.
3. Save to open a pull request for `.github/codehawk.json` or update the existing setup pull request. The merge step links to that pull request. Review and merge it into the default branch to apply the change.

The page offers OpenAI, Anthropic, Google and Cloudflare AI Gateway models from its priced lists. If the repository uses a custom provider or a model outside those lists, keep the provider and model from the file to save spend caps. You can also change job models that inherit a provider with models in the list. Jobs with their own provider stay in the file.

To change a custom provider or model, edit [the settings file](configuration.md#models-and-spend-caps). You can also switch to a listed provider and model on the setup page.

Model keys go directly into GitHub Actions secrets. The page never receives them and keeps no settings in browser storage. See [the Worker privacy note](token-worker.md#setup-page-api) for how sign-in and settings changes are handled.

If a repository is missing, confirm your GitHub account can write to it and the App installation includes it. If the settings changed after you opened the form, reload the repository settings and review them before saving again.
