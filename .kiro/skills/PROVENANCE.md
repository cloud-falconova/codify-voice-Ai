# Workspace skills: provenance and review

Imported for requirements v1.1 U1.2 using Kiro's workspace skill mechanism (`.kiro/skills/<name>/SKILL.md`,
https://kiro.dev/docs/skills/). Each skill is copied byte-for-byte from a pinned upstream commit.
`skills.sha256` lists every file; CI (`workflow-hygiene`) fails if any file changes without the manifest
being regenerated in a reviewed commit.

| Skill | Upstream | Commit | License |
|---|---|---|---|
| ui-ux-pro-max | github.com/nextlevelbuilder/ui-ux-pro-max-skill `.claude/skills/ui-ux-pro-max` | c5bf3c9af7498dd38ffc0cf74b3c244208d42ea6 | MIT (`ui-ux-pro-max/LICENSE`) |
| frontend-design | github.com/anthropics/skills `skills/frontend-design` | 719bc4d770751e89b8937629f83a2f87bcdef070 | Apache-2.0 (`frontend-design/LICENSE.txt`) |
| vercel-react-best-practices | github.com/vercel-labs/agent-skills `skills/react-best-practices` | 18e8440f8e9eebe072fe1617bf19af957e942a97 | MIT (per SKILL.md frontmatter) |
| web-design-guidelines | github.com/vercel-labs/agent-skills `skills/web-design-guidelines` | 18e8440f8e9eebe072fe1617bf19af957e942a97 | per upstream repository |
| vercel-composition-patterns | github.com/vercel-labs/agent-skills `skills/composition-patterns` | 18e8440f8e9eebe072fe1617bf19af957e942a97 | MIT (per SKILL.md frontmatter) |

Folder names follow each skill's `name` field, as Kiro requires (the two Vercel skills are named
`vercel-react-best-practices` and `vercel-composition-patterns` upstream).

## Review (30 Dec 2026)

- **Executable content.** Only `ui-ux-pro-max/scripts/*.py`: Python standard library only (csv, json, re,
  argparse, pathlib, …). No network, subprocess, `eval`/`exec` or deserialisation of untrusted data.
  The scripts read the bundled CSVs and write files only when run with `--persist`, `--output-dir` or
  `--preview`. They are never run in CI or by the product; they are a local design-research tool.
- **Network.** web-design-guidelines bundles `references/command.md` pinned to upstream
  web-interface-guidelines commit 434b7f91364665f2f733b310ec54809bf8f37937 with SHA-256
  `d246b026f4f29b5823a9cc857f9edf3d2507002e055e32040cadeaf3b38e0234` (verified on import) and instructs
  not to fetch rules from the network. Links in the other skills are documentation references only.
- **Instructions.** No content attempts to change agent permissions, credentials or repository
  settings. Skill guidance is advisory: the owner's requirements (`.kiro/specs/…/requirements-v1.1.md`)
  win where they differ, e.g. the fixed ivory/charcoal/orange palette and restrained neumorphism.
- **Not imported** (size or irrelevance to a Next.js web app): ui-ux-pro-max's upstream test suite,
  `google-fonts.csv`, `google-font-licenses.json`, `phosphor-icons-upstream.json`,
  `data-provenance.json` and stack CSVs for
  non-web frameworks. Font lookups that need the Google catalog therefore return no data.
  (`motion-principles.csv` is referenced by the scripts but does not exist at the pinned commit.)
- **Excluded from product tooling.** Ruff and CodeQL skip `.kiro/skills/`; Docker images do not include
  `.kiro/`.

## Updating

Fetch the new upstream commit, diff it against this folder, review every changed file (especially
scripts), then regenerate the manifest:

    cd .kiro/skills && find . -type f ! -name skills.sha256 ! -name PROVENANCE.md | LC_ALL=C sort | xargs sha256sum > skills.sha256
