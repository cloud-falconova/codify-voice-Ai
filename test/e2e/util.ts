import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { Page } from 'playwright-core';

export function chromiumPath(): string | undefined {
  return [
    process.env.CHROMIUM_PATH,
    '/opt/playwright/chromium_headless_shell-1232/chrome-headless-shell-linux64/chrome-headless-shell',
  ].find((p) => p && existsSync(p));
}

/** Lightweight automated a11y heuristics (no axe-core available offline). */
export async function a11y(page: Page, label: string): Promise<void> {
  const problems = await page.evaluate(() => {
    const out: string[] = [];
    if (!document.documentElement.lang) out.push('html lang missing');
    if (!document.querySelector('main')) out.push('no <main> landmark');
    if (document.querySelectorAll('h1').length !== 1)
      out.push(`expected one h1, got ${document.querySelectorAll('h1').length}`);
    const ids = new Map<string, number>();
    document.querySelectorAll('[id]').forEach((e) => ids.set(e.id, (ids.get(e.id) ?? 0) + 1));
    for (const [id, n] of ids) if (n > 1) out.push(`duplicate id ${id}`);
    document.querySelectorAll('input:not([type=hidden]), select, textarea').forEach((el) => {
      const e = el as HTMLInputElement;
      const labelled =
        (e.id && document.querySelector(`label[for="${e.id}"]`)) ||
        e.getAttribute('aria-label') ||
        e.closest('label');
      if (!labelled) out.push(`unlabelled ${e.tagName.toLowerCase()} name=${e.name}`);
    });
    document.querySelectorAll('button, a[href]').forEach((el) => {
      if (
        !(el.textContent ?? '').trim() &&
        !el.getAttribute('aria-label') &&
        el.getAttribute('aria-hidden') !== 'true' &&
        el.getAttribute('tabindex') !== '-1'
      )
        out.push(`control without name: ${el.outerHTML.slice(0, 80)}`);
    });
    document.querySelectorAll('img').forEach((i) => {
      if (!i.hasAttribute('alt')) out.push('img without alt');
    });
    const heads = Array.from(document.querySelectorAll('h1,h2,h3,h4')).map((h) =>
      Number(h.tagName[1]),
    );
    for (let i = 1; i < heads.length; i++)
      if (heads[i] - heads[i - 1] > 1) {
        out.push(`heading level skips from h${heads[i - 1]} to h${heads[i]}`);
        break;
      }
    return out;
  });
  assert.deepEqual(problems, [], `${label}: ${problems.join('; ')}`);
}
