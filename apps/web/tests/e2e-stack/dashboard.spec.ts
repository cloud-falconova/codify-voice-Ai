import { devices, expect, test } from '@playwright/test';
import { accessible, signIn, signUp, uniqueEmail } from './helpers';

const API = process.env.STACK_API_URL ?? 'http://127.0.0.1:8000';
const PASSWORD = 'a long and memorable passphrase';

test('dashboard shows exact values, edits and persists layout, guards unsaved changes', async ({
  page,
  browser,
}) => {
  const owner = uniqueEmail('dash');
  await signUp(page, owner, PASSWORD, 'Vizag Diagnostics');
  await signIn(page, owner, PASSWORD);
  await expect(page).toHaveURL(/\/app$/);
  await expect(page).toHaveTitle('Overview · Codify Voice');
  await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
  await expect(page.locator('.workspace-name')).toHaveText('Vizag Diagnostics');

  const widget = (id: string) => page.locator(`[data-widget="${id}"]`);
  await expect(widget('members_total').locator('.kpi-value .visually-hidden')).toHaveText('1');
  await expect(widget('workspace_readiness')).toContainText('0 of 3 done');
  await expect(widget('api_error_rate_7d')).toContainText('—');
  await accessible(page);
  await page.screenshot({ path: 'test-results/stack-overview-desktop.png', fullPage: true });

  // Real API traffic changes real numbers: one success and one denied request.
  await page.getByRole('link', { name: 'Developers', exact: true }).click();
  await expect(page).toHaveTitle('Developers · Codify Voice');
  await page.getByLabel('Key name').fill('Dash key');
  await page.getByRole('button', { name: 'Create key' }).click();
  const token = (await page.getByTestId('reveal-token').textContent())?.trim() ?? '';
  const ok = await fetch(`${API}/v1/workspace`, { headers: { authorization: `Bearer ${token}` } });
  const denied = await fetch(`${API}/v1/workspace/members`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect([ok.status, denied.status]).toEqual([200, 403]);
  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await expect(widget('api_requests_7d')).toContainText('2 requests · 1 errors');
  await expect(widget('api_error_rate_7d')).toContainText('50%');
  await expect(widget('api_error_rate_7d')).toContainText('1 of 2 all API-key requests');
  await expect(widget('workspace_readiness')).toContainText('1 of 3 done');

  // Chart columns are reachable by keyboard and announce exact values.
  const columns = widget('api_requests_7d').locator('g.chart-col');
  await expect(columns).toHaveCount(7);
  await columns.last().focus();
  await expect(columns.last()).toHaveAttribute('aria-label', /: 2 requests, 1 errors$/);

  // Edit: hide a widget, move another with the keyboard, save, reload: the layout persists.
  await page.getByRole('button', { name: 'Widgets' }).click();
  await page.getByRole('menuitem', { name: 'Edit layout' }).click();
  await widget('my_sessions').getByRole('button', { name: /Hide/ }).click();
  await page.getByRole('button', { name: 'Move Members later' }).press('Enter');
  await accessible(page);
  await page.getByRole('button', { name: 'Save layout' }).click();
  await expect(page.getByText('Layout saved.')).toBeVisible();
  const order = async () =>
    page
      .locator('[data-widget]')
      .evaluateAll((els) => els.map((e) => e.getAttribute('data-widget')));
  const savedOrder = await order();
  expect(savedOrder).not.toContain('my_sessions');
  await page.reload();
  expect(await order()).toEqual(savedOrder);

  // Catalog: search, honest unavailable entries, add back the hidden widget.
  await page.getByRole('button', { name: 'Widgets' }).click();
  await page.getByRole('menuitem', { name: 'Add widgets' }).click();
  const catalog = page.getByRole('dialog', { name: 'Add widgets' });
  await expect(catalog).toBeVisible();
  await catalog.getByLabel('Search widgets').fill('wallet');
  await expect(catalog.getByText(/Arrives with Results and billing/)).toBeVisible();
  await catalog.getByLabel('Search widgets').fill('devices');
  await catalog.getByRole('button', { name: /Select Your signed-in devices/ }).click();
  await accessible(page);
  await page.screenshot({ path: 'test-results/stack-catalog-desktop.png' });
  await catalog.getByRole('button', { name: 'Add 1 widget' }).click();
  await expect(widget('my_sessions')).toBeVisible();

  // Unsaved-changes guard on in-app navigation.
  await page.getByRole('link', { name: 'Members', exact: true }).click();
  const guard = page.getByRole('dialog', { name: 'Save your layout changes?' });
  await expect(guard).toBeVisible();
  await guard.getByRole('button', { name: 'Continue editing' }).click();
  await expect(page).toHaveURL(/\/app$/);
  await page.getByRole('link', { name: 'Members', exact: true }).click();
  await guard.getByRole('button', { name: 'Save and leave' }).click();
  await expect(page).toHaveURL(/\/app\/members$/);
  await page.goBack();
  await expect(widget('my_sessions')).toBeVisible();

  // Sidebar preference persists per user and workspace.
  const shell = page.locator('.shell');
  const saving = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith('/app'),
  );
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await saving;
  await expect(shell).toHaveAttribute('data-sidebar', 'collapsed');
  await page.reload();
  await expect(shell).toHaveAttribute('data-sidebar', 'collapsed');
  const securityLink = page.getByRole('link', { name: 'Security', exact: true });
  await securityLink.hover();
  await expect
    .poll(() => securityLink.locator('.nav-tip').evaluate((el) => getComputedStyle(el).opacity))
    .toBe('1');
  await page.getByRole('button', { name: 'Expand sidebar' }).click();
  await expect(shell).toHaveAttribute('data-sidebar', 'expanded');

  // Command search finds real records and pages, by keyboard.
  await page.keyboard.press('Control+k');
  const search = page.getByRole('dialog', { name: 'Search' });
  await expect(search).toBeVisible();
  await search.getByRole('combobox').fill('dash key');
  await expect(search.getByRole('option', { name: /Dash key/ })).toBeVisible();
  await search.getByRole('combobox').fill('zzzz-no-match');
  await expect(search.getByText(/No matches for/)).toBeVisible();
  await search.getByRole('combobox').fill('dash key');
  // Results for an earlier query are never reused, so wait for this query's answer.
  await expect(search.getByRole('option', { name: /Dash key/ })).toBeVisible();
  await search.getByRole('combobox').press('Enter');
  await expect(page).toHaveURL(/\/app\/developers$/);

  // Phone: the rail becomes a drawer; navigation closes it.
  const phone = await browser.newContext({ ...devices['Pixel 7'] });
  const mobile = await phone.newPage();
  await signIn(mobile, owner, PASSWORD);
  await expect(mobile).toHaveURL(/\/app$/);
  await mobile.getByRole('button', { name: 'Open navigation' }).click();
  const drawer = mobile.getByRole('dialog', { name: 'Navigation' });
  await expect(drawer).toBeVisible();
  await drawer.getByRole('link', { name: 'Security', exact: true }).click();
  await expect(mobile).toHaveURL(/\/app\/security$/);
  await expect(drawer).toBeHidden();
  await accessible(mobile);
  await mobile.goto('/app');
  await mobile.screenshot({ path: 'test-results/stack-overview-mobile.png', fullPage: true });
  const overflow = await mobile.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
  await phone.close();
});

test('browser Back asks before discarding layout edits, and behaves normally once saved', async ({
  page,
}) => {
  const owner = uniqueEmail('back');
  await signUp(page, owner, PASSWORD, 'Guntur Dental');
  await signIn(page, owner, PASSWORD);
  await expect(page).toHaveURL(/\/app$/);
  const widget = (id: string) => page.locator(`[data-widget="${id}"]`);

  // History: … → Members → Overview.
  await page.getByRole('link', { name: 'Members', exact: true }).click();
  await expect(page).toHaveURL(/\/app\/members$/);
  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await expect(page).toHaveURL(/\/app$/);

  const edit = async () => {
    await page.getByRole('button', { name: 'Widgets' }).click();
    await page.getByRole('menuitem', { name: 'Edit layout' }).click();
    await widget('my_sessions').getByRole('button', { name: /Hide/ }).click();
    await expect(widget('my_sessions')).toHaveCount(0);
  };
  const guard = page.getByRole('dialog', { name: 'Save your layout changes?' });

  // Back with unsaved edits: the page stays, asks, and keeps the edits on "Continue editing".
  await edit();
  await page.goBack();
  await expect(guard).toBeVisible();
  await expect(page).toHaveURL(/\/app$/);
  await guard.getByRole('button', { name: 'Continue editing' }).click();
  await expect(guard).toBeHidden();
  await expect(widget('my_sessions')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save layout' })).toBeEnabled();

  // Back again, then "Discard and leave": we arrive on the previous page, edits are gone.
  await page.goBack();
  await expect(guard).toBeVisible();
  await guard.getByRole('button', { name: 'Discard and leave' }).click();
  await expect(page).toHaveURL(/\/app\/members$/);
  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await expect(widget('my_sessions')).toBeVisible();

  // Back with edits, "Save and leave": saved, then the previous page.
  await edit();
  await page.goBack();
  await guard.getByRole('button', { name: 'Save and leave' }).click();
  await expect(page).toHaveURL(/\/app\/members$/);
  await page.getByRole('link', { name: 'Overview', exact: true }).click();
  await expect(widget('my_sessions')).toHaveCount(0);

  // After an ordinary save, one Back press leaves straight away (no leftover guard entry).
  await page.getByRole('button', { name: 'Widgets' }).click();
  await page.getByRole('menuitem', { name: 'Add widgets' }).click();
  const catalog = page.getByRole('dialog', { name: 'Add widgets' });
  await catalog.getByLabel('Search widgets').fill('devices');
  await catalog.getByRole('button', { name: /Select Your signed-in devices/ }).click();
  await catalog.getByRole('button', { name: 'Add 1 widget' }).click();
  await page.getByRole('button', { name: 'Save layout' }).click();
  await expect(page.getByText('Layout saved.')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/app\/members$/);
  await expect(guard).toBeHidden();
});
