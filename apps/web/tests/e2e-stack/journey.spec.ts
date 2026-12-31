import { expect, test } from '@playwright/test';
import { accessible, linkFromEmail, signIn, signUp, totp, uniqueEmail } from './helpers';

const API = process.env.STACK_API_URL ?? 'http://127.0.0.1:8000';
const PASSWORD = 'a long and memorable passphrase';

test('owner journey: signup, MFA, invite a teammate, API key, password reset', async ({
  page,
  browser,
}) => {
  const owner = uniqueEmail('owner');
  await signUp(page, owner, PASSWORD, 'Hyderabad Clinics');
  await accessible(page);
  // A wrong password gets the generic message, and the email stays filled in.
  await page.goto('/login');
  await page.getByLabel('Work email').fill(owner);
  await page.getByLabel('Password').fill('not the right passphrase');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('Email or password is incorrect.')).toBeVisible();
  await expect(page.getByLabel('Work email')).toHaveValue(owner);
  await signIn(page, owner, PASSWORD);
  await expect(page).toHaveURL(/\/app$/);
  await expect(page.locator('.workspace-name')).toHaveText('Hyderabad Clinics');
  await accessible(page);

  // Session cookie is sealed and HttpOnly; no bearer token reaches the page.
  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name.endsWith('cv_session'));
  expect(session?.httpOnly).toBe(true);
  expect(session?.sameSite).toBe('Lax');
  expect(await page.content()).not.toContain('crt_');

  // Turn on two-step verification.
  await page.getByRole('link', { name: 'Security', exact: true }).click();
  await page.getByLabel('Your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Start setup' }).click();
  const secret = (await page.getByTestId('reveal-secret').textContent())?.trim() ?? '';
  expect(secret).toMatch(/^[A-Z2-7]{32}$/);
  await page.getByLabel('6-digit code from your app').fill(totp(secret));
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByText('Two-step verification is on.')).toBeVisible();
  await expect(page.locator('ul.codes li')).toHaveCount(10);
  await accessible(page);

  // Sign out, then sign back in with the second step.
  await page.getByRole('button', { name: 'Sign out', exact: true }).first().click();
  await expect(page).toHaveURL(/\/login\?notice=signed_out$/);
  await signIn(page, owner, PASSWORD);
  await expect(page).toHaveURL(/\/login\/verify$/);
  await accessible(page);
  await page.getByLabel('Authentication code').fill(totp(secret, 1));
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page).toHaveURL(/\/app$/);

  // Invite a teammate as operator.
  const mate = uniqueEmail('mate');
  await page.getByRole('link', { name: 'Members', exact: true }).click();
  await page.getByLabel('Email').fill(mate);
  await page.getByLabel('Role', { exact: true }).selectOption('operator');
  await page.getByRole('button', { name: 'Send invitation' }).click();
  await expect(page.getByText(`Invitation sent to ${mate}.`)).toBeVisible();
  await accessible(page);
  const inviteLink = await linkFromEmail(mate, /invited/);

  // The teammate signs up, opens the link and joins.
  const mateCtx = await browser.newContext();
  const matePage = await mateCtx.newPage();
  await signUp(matePage, mate, PASSWORD, 'Teammate Personal');
  await signIn(matePage, mate, PASSWORD);
  await expect(matePage).toHaveURL(/\/app$/);
  await matePage.goto(new URL(inviteLink).pathname + new URL(inviteLink).search);
  await expect(matePage).toHaveURL(/\/invite$/);
  await matePage.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(matePage).toHaveURL(/\/app\?notice=joined$/);
  await expect(matePage.locator('.workspace-name')).toHaveText('Hyderabad Clinics');
  await matePage.getByRole('link', { name: 'Developers', exact: true }).click();
  await expect(matePage.getByText('Only owners and admins can manage API keys.')).toBeVisible();

  // The owner creates an API key; it works against the API and is shown once.
  await page.getByRole('link', { name: 'Developers', exact: true }).click();
  await page.getByLabel('Key name').fill('CRM sync');
  await page.getByRole('button', { name: 'Create key' }).click();
  const token = (await page.getByTestId('reveal-token').textContent())?.trim() ?? '';
  expect(token).toMatch(/^cvk_[a-z0-9]{8}_/);
  const ws = await fetch(`${API}/v1/workspace`, { headers: { authorization: `Bearer ${token}` } });
  expect(ws.status).toBe(200);
  expect(((await ws.json()) as { name: string }).name).toBe('Hyderabad Clinics');
  await page.reload();
  await expect(page.getByText(token)).toHaveCount(0);
  await accessible(page);

  // Password reset for the teammate through the emailed link.
  await mateCtx.clearCookies();
  await matePage.goto('/forgot-password');
  await matePage.getByLabel('Work email').fill(mate);
  await matePage.getByRole('button', { name: 'Send reset link' }).click();
  await expect(matePage.getByText(/we've sent a reset link/)).toBeVisible();
  const resetLink = await linkFromEmail(mate, /Reset your/);
  await matePage.goto(new URL(resetLink).pathname + new URL(resetLink).search);
  await expect(matePage).toHaveURL(/\/reset-password$/);
  await matePage.getByLabel('New password', { exact: true }).fill('another long memorable phrase');
  await matePage.getByRole('button', { name: 'Change password' }).click();
  await expect(matePage).toHaveURL(/\/login\?notice=reset_done$/);
  await signIn(matePage, mate, 'another long memorable phrase');
  await expect(matePage).toHaveURL(/\/app$/);
  await mateCtx.close();
});
