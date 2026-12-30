# ADR 0008: CI-verified builds with reviewed lockfiles and least-privilege workflows

Status: accepted as a temporary fallback (30 Dec). Replace with an equipped development environment (registry + Docker access) as soon as one is available.

**Context.** The development sandbox has no access to npm, PyPI, Docker or vendor documentation. GitHub Actions runners have internet access, and their logs are readable from the sandbox.

**Decision.**

- Code is authored in the sandbox; installs, type checks, tests, container builds and scans run in CI. Results are reported only from the run on the exact commit.
- CI never writes to the repository. A `lock` job resolves dependencies with a read-only token; if a lockfile is missing or stale it prints the lockfile (gzip + base64 + SHA-256) to the log and fails. The author reviews it and commits it to the **PR branch only**. All other jobs install strictly from committed locks.
- Workflows: `permissions: {}` at the top, minimal per-job grants, actions pinned to commit SHAs, tool binaries checksum-verified, `persist-credentials: false`, no `pull_request_target`, no secrets in PR jobs.
- `main` is protected: pull requests required, required status checks must pass on the latest commit, rules apply to administrators, no force pushes or deletions. With a single maintainer, required approvals are set to 0 so the maintainer is not locked out; review happens in the PR and an independent approval requirement is enabled as soon as a second maintainer exists.

**Consequences.** Slower iteration; no CI token can alter code or locks; every dependency change is visible in review.
