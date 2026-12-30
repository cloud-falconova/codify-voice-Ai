import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test('home renders with strict CSP, honest status and no accessibility violations', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  const res = await page.goto('/');
  expect(res?.status()).toBe(200);
  const csp = res?.headers()['content-security-policy'] ?? '';
  expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+'/);
  expect(csp).not.toContain('unsafe-inline');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByText('Simulated', { exact: true })).toBeVisible();
  const axe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
  await page.screenshot({ path: `test-results/home-${info.project.name}.png`, fullPage: true });
  expect(errors).toEqual([]);
});

test('health endpoint', async ({ request }) => {
  const r = await request.get('/healthz');
  expect(r.ok()).toBe(true);
  expect((await r.json()).service).toBe('web');
});
