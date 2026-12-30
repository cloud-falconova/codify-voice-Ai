# Protecting `main`

The automation token used for development cannot change repository administration settings (HTTP 403), so a maintainer applies this once.

## What the rule enforces

- Changes reach `main` only through pull requests; force pushes and branch deletion are blocked.
- Required status checks must pass on the latest commit of the PR (`strict`): currently `legacy-tests`, `secret-scan`, `workflow-hygiene`. Each phase adds its checks to this list (only ever adding, never removing).
- Review threads must be resolved. Required approvals are **0** because the repository has a single maintainer, who cannot approve their own PRs; raise it to 1 (and enable code-owner review) as soon as a second maintainer is added.
- **No bypass actors**: the rule applies to administrators too.

## Apply it

Settings → Rules → Rulesets → New ruleset → Import a ruleset → choose `.github/rulesets/protect-main.json`.

Or with the GitHub CLI as a repository admin:

```bash
gh api -X POST repos/cloud-falconova/codify-voice-Ai/rulesets --input .github/rulesets/protect-main.json
```

Verify: `gh api repos/cloud-falconova/codify-voice-Ai/rules/branches/main` lists `deletion`, `non_fast_forward`, `pull_request` and `required_status_checks`.
