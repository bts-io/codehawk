# Changelog

Every release is a signed tag. Pin the reusable workflows and actions to the full commit the tag points at, as the setup pull request does. Each GitHub Release lists that commit, the bundle checksums and the build attestation.

## v1.0.0 (2026-12-04)

First public release.

- The Code Hawk GitHub App and its setup page, which opens a setup pull request with pinned workflows and a settings file.
- Pull request scans with Semgrep CE, Gitleaks, zizmor and OSV-Scanner, with no model calls.
- Pull request reviews with findings on added lines, one summary kept current, replies in review threads and repository context from callers and related code.
- Settings commands, models chosen per job in `.github/codehawk.json` on the default branch, and optional spend caps per job.
- Weekly area reviews that file only findings an independent model confirms.
- Verified fix requests from labelled issues or trusted maintainers, opened as draft pull requests with a test that fails before the fix and passes after it.
- Recorded browser flows against a seeded app, with evidence for each flow.
- The token Worker at https://token.codehawk.app, which trusts only signed releases.
