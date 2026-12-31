import { createHmac } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

const MAILPIT = process.env.STACK_MAILPIT_URL ?? 'http://127.0.0.1:8025';

export function uniqueEmail(tag: string): string {
  return `${tag}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.test`;
}

function base32(secret: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secret.replace(/=+$/, '').toUpperCase()) {
    const i = alphabet.indexOf(ch);
    if (i < 0) throw new Error('bad base32');
    bits += i.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}

/** RFC 6238 TOTP for the given step offset from now. */
export function totp(secret: string, offset = 0): string {
  const step = Math.floor(Date.now() / 1000 / 30) + offset;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', base32(secret)).update(msg).digest();
  const o = digest[digest.length - 1]! & 0x0f;
  const value = digest.readUInt32BE(o) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, '0');
}

interface MailSummary {
  ID: string;
  Subject: string;
  To: Array<{ Address: string }>;
}

/** Waits for the newest email to `to` whose subject matches, and returns the first link in it. */
export async function linkFromEmail(to: string, subject: RegExp): Promise<string> {
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}`);
    if (res.ok) {
      const body = (await res.json()) as { messages: MailSummary[] };
      const hit = body.messages.find((m) => subject.test(m.Subject));
      if (hit) {
        const msg = (await (await fetch(`${MAILPIT}/api/v1/message/${hit.ID}`)).json()) as {
          Text: string;
        };
        const link = msg.Text.match(/https?:\/\/\S+token=\S+/)?.[0];
        if (link) return link;
      }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`no email matching ${subject} to ${to}`);
}

export async function accessible(page: Page): Promise<void> {
  // Let entrance animations finish first: axe measures colours as rendered, and text that is still
  // fading in reports a lower contrast than people see once the page settles.
  await page.evaluate(async () => {
    const finite = document
      .getAnimations()
      .filter((a) => a.effect?.getTiming().iterations !== Infinity);
    await Promise.all(finite.map((a) => a.finished.catch(() => undefined)));
  });
  const axe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();
  // Name the offending elements, so a failure says what to fix without opening the trace.
  expect(
    axe.violations.map(
      (v) => `${v.id}: ${v.help} [${v.nodes.map((n) => n.target.join(' ')).join(', ')}]`,
    ),
  ).toEqual([]);
}

export async function signUp(page: Page, email: string, password: string, workspace: string) {
  await page.goto('/signup');
  await page.getByLabel('Your name').fill('Priya Reddy');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Workspace name').fill(workspace);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/login\?notice=signup$/);
  await expect(
    page.getByText('Check your email for a link to activate your account.'),
  ).toBeVisible();
  // Accounts exist only after the mailbox owner opens the emailed link.
  const link = new URL(await linkFromEmail(email, /Activate your/));
  await page.goto(link.pathname + link.search);
  await expect(page).toHaveURL(/\/activate$/);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Activate account' }).click();
  await expect(page).toHaveURL(/\/login\?notice=activated$/);
}

export async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}
