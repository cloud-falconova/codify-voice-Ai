# ADR 0008: CI-verified builds and generated lockfiles

Status: proposed

**Context.** The development sandbox has no access to npm, PyPI, Docker or vendor documentation. GitHub Actions runners have internet access, and their logs can be read back.

**Decision.** Code is authored in the sandbox; installation, lockfile generation, type checks, tests, container builds and scans run in CI. A `deps` workflow resolves dependencies and commits `uv.lock` and `pnpm-lock.yaml` to the PR branch for review. Results are reported only from CI runs on the exact commit.

**Consequences.** Slower iteration. Screens are reviewed via Playwright screenshots uploaded as CI artifacts. Branch protection on `main` should require these checks.
