/**
 * Project lint rules that complement `tsc --strict` (no typescript-eslint is available offline).
 * Fails on: console.* in src, explicit `any`, focused tests, hard-coded colors outside the
 * token source, inline <script> or style attributes in UI, and secret-looking literals.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const problems: string[] = [];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (['node_modules', '.git', 'data', 'coverage', 'screenshots'].includes(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const files = walk(root).filter((f) => /\.(ts|css|js)$/.test(f));
for (const f of files) {
  const rel = relative(root, f);
  const text = readFileSync(f, 'utf8');
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const at = `${rel}:${i + 1}`;
    if (rel.startsWith('src/') && /\bconsole\.(log|info|debug|warn|error)\(/.test(line))
      problems.push(`${at} use log() instead of console`);
    if (
      rel.endsWith('.ts') &&
      rel !== 'scripts/lint.ts' &&
      /(:\s*any\b|\bas any\b|<any>)/.test(line)
    )
      problems.push(`${at} explicit any`);
    if (rel.startsWith('test/') && /\b(it|test|describe)\.only\(/.test(line))
      problems.push(`${at} focused test`);
    if ((rel.startsWith('src/ui/') || rel === 'public/app.css') && /#[0-9a-fA-F]{6}\b/.test(line))
      problems.push(`${at} hard-coded color; use a token from src/theme/tokens.ts`);
    if (rel.startsWith('src/ui/') && /<script(?![^>]*src=)/.test(line))
      problems.push(`${at} inline script (CSP forbids it)`);
    if (rel.startsWith('src/') && /\sstyle="/.test(line))
      problems.push(`${at} inline style attribute (CSP forbids it; use a class)`);
    if (
      /(sk_live_[0-9a-zA-Z]{8,}|AKIA[0-9A-Z]{16}|-----BEGIN (RSA |EC )?PRIVATE KEY-----)/.test(line)
    )
      problems.push(`${at} secret-looking literal`);
  });
}

if (problems.length) {
  process.stderr.write(
    `Lint failed (${problems.length}):\n${problems.map((p) => `  ${p}`).join('\n')}\n`,
  );
  process.exit(1);
}
process.stdout.write(`Lint passed (${files.length} files).\n`);
