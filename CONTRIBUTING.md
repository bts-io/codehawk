# Contributing

Follow the [code of conduct](CODE_OF_CONDUCT.md) when participating in the project. It explains how to report a concern privately.

Install dependencies with `bun install`. Run `bun run build` after changing action code to refresh the bundles, then run `bun run verify` for lint, typecheck, tests and the distribution check.

Enable the pre-commit hook with `git config core.hooksPath .githooks`. The `.githooks/pre-commit` hook refuses commits outside UTC, including explicit author and committer dates with other offsets. Make signed commits with `TZ=UTC git commit -S` and use `type(scope): plain sentence` messages without trailers.

Follow the [two-commit self-pin process](docs/pinning-and-development.md): commit code and rebuilt bundles first, then update internal action references to that code commit in a separate final commit and verify again.

Pull requests from forks get no secrets. Keep tests independent of live credentials and services.

Forgejo CI runs on the standard runner and skips the one test that needs a real Docker daemon, by setting `CODEHAWK_SKIP_DOCKER_ISOLATION=1`. GitHub CI on the public repository runs the full suite, that test included, on every pull request, push to `main` and release tag. Changes to the sandbox code (`packages/action/src/child-sandbox.ts` and `test-support/inference/`) need one local run of `packages/action/src/inference-isolation.test.ts` with Docker before they merge.
