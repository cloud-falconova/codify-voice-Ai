#!/usr/bin/env node
// Verifies that every package version in a pnpm lockfile was published at least
// `minimumReleaseAge` minutes ago, using publish times from the npm registry.
// Independent of pnpm's own enforcement, so the policy holds whichever pnpm
// version a developer runs. No dependencies; Node 24+.
// Usage: check-release-age.mjs <pnpm-lock.yaml> <pnpm-workspace.yaml>
import { readFileSync } from "node:fs";

const [lockPath, wsPath] = process.argv.slice(2);
if (!lockPath || !wsPath) {
  console.error(
    "usage: check-release-age.mjs <pnpm-lock.yaml> <pnpm-workspace.yaml>",
  );
  process.exit(2);
}
const ageMatch = readFileSync(wsPath, "utf8").match(
  /^minimumReleaseAge:\s*(\d+)\s*$/m,
);
if (!ageMatch) {
  console.error(`minimumReleaseAge not set in ${wsPath}`);
  process.exit(2);
}
const minAgeMs = Number(ageMatch[1]) * 60_000;

// Collect "name@version" keys from the top-level `packages:` section.
const lines = readFileSync(lockPath, "utf8").split("\n");
const start = lines.indexOf("packages:");
if (start < 0) {
  console.error("no packages: section in lockfile");
  process.exit(2);
}
const entries = [];
for (const line of lines.slice(start + 1)) {
  if (/^\S/.test(line)) break; // next top-level section
  const m = line.match(/^ {2}'?((?:@[^/@\s']+\/)?[^@\s']+)@([^(':\s]+)'?:\s*$/);
  if (m) entries.push({ name: m[1], version: m[2] });
}
if (entries.length === 0) {
  console.error("parsed zero packages; refusing to pass");
  process.exit(2);
}

const byName = new Map();
for (const e of entries)
  byName.set(e.name, [...(byName.get(e.name) ?? []), e.version]);

async function publishTimes(name) {
  if (!/^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name))
    throw new Error(`invalid package name: ${name}`);
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()).time ?? {};
    } catch (err) {
      if (attempt >= 3) throw new Error(`${name}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

const now = Date.now();
const results = [];
const names = [...byName.keys()];
let next = 0;
await Promise.all(
  Array.from({ length: 16 }, async () => {
    while (next < names.length) {
      const name = names[next++];
      const times = await publishTimes(name);
      for (const version of byName.get(name)) {
        const t = times[version];
        results.push({
          id: `${name}@${version}`,
          ageMs: t ? now - Date.parse(t) : NaN,
        });
      }
    }
  }),
);

const days = (ms) => (ms / 86_400_000).toFixed(1);
const unknown = results.filter((r) => Number.isNaN(r.ageMs));
const young = results.filter((r) => r.ageMs < minAgeMs);
results.sort((a, b) => a.ageMs - b.ageMs);
console.log(
  `checked ${results.length} package versions; policy >= ${days(minAgeMs)} days`,
);
console.log("youngest:");
for (const r of results.slice(0, 10))
  console.log(`  ${r.id}  ${days(r.ageMs)} days`);
for (const r of unknown) console.log(`::error::no publish time for ${r.id}`);
for (const r of young)
  console.log(
    `::error::${r.id} is ${days(r.ageMs)} days old (< ${days(minAgeMs)})`,
  );
process.exit(unknown.length || young.length ? 1 : 0);
