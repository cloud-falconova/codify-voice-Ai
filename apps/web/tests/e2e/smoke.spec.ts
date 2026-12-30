import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

async function noViolations(page: Page) {
  const axe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
}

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
  await noViolations(page);
  await page.screenshot({ path: `test-results/home-${info.project.name}.png`, fullPage: true });
  expect(errors).toEqual([]);
});

for (const [path, heading] of [
  ['/login', 'Sign in'],
  ['/signup', 'Create your account'],
  ['/forgot-password', 'Reset your password'],
  ['/reset-password', 'Choose a new password'],
] as const) {
  test(`${path} is accessible and labelled`, async ({ page }, info) => {
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    expect(res?.headers()['cache-control'] ?? '').toContain('no-store');
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    await noViolations(page);
    await page.screenshot({
      path: `test-results${path.replace(/\//g, '-')}-${info.project.name}.png`,
      fullPage: true,
    });
  });
}

test('the app requires a session', async ({ page }) => {
  await page.goto('/app');
  await expect(page).toHaveURL(/\/login$/);
});

test('one-time link tokens are moved out of the URL', async ({ page }) => {
  const res = await page.request.get('/reset-password?token=abc123def456', { maxRedirects: 0 });
  expect(res.status()).toBe(303);
  expect(res.headers().location).toMatch(/\/reset-password$/);
  expect(res.headers()['set-cookie'] ?? '').toMatch(/cv_reset=abc123def456; .*HttpOnly/i);
});

test('health endpoint', async ({ request }) => {
  const r = await request.get('/healthz');
  expect(r.ok()).toBe(true);
  expect((await r.json()).service).toBe('web');
});
