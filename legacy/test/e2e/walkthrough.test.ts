/**
 * Browser E2E: signup → onboarding → agent → facts → rehearsal → publish → route → simulated
 * call → conversation drawer → billing → sign-out. Runs a11y heuristics on every route and
 * fails on console errors. Screenshots go to docs/screenshots.
 * Needs a Chromium binary: set CHROMIUM_PATH or install via `npx playwright-core install chromium`.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { startServer, testCtx } from '../helpers.ts';

const candidates = [
  process.env.CHROMIUM_PATH,
  '/opt/playwright/chromium_headless_shell-1232/chrome-headless-shell-linux64/chrome-headless-shell',
].filter(Boolean) as string[];
const executablePath = candidates.find((p) => existsSync(p));
let pw: typeof import('playwright-core') | null = null;
try {
  pw = await import('playwright-core');
} catch {
  pw = null;
}
const skip = !pw ? 'playwright-core not installed' : false;

const SHOTS = new URL('../../../docs/screenshots/', import.meta.url).pathname;
mkdirSync(SHOTS, { recursive: true });
const { ctx } = testCtx();
let base = '';
let close: () => Promise<void>;
before(async () => ({ base, close } = await startServer(ctx)));
after(async () => close());

type Page = import('playwright-core').Page;

async function a11y(page: Page, label: string): Promise<void> {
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
    return out;
  });
  assert.deepEqual(problems, [], `${label}: ${problems.join('; ')}`);
}

test(
  'full walkthrough in a real browser (desktop + mobile)',
  { skip, timeout: 120_000 },
  async () => {
    const browser = await pw!.chromium.launch({ executablePath });
    const errors: string[] = [];
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
      const page = await context.newPage();
      // Deliberate invalid form submits return 400/401 documents; Chromium logs those as console errors.
      const expected = /Failed to load resource: the server responded with a status of 40[01]/;
      page.on('console', (m) => {
        if (m.type() === 'error' && !expected.test(m.text()))
          errors.push(`${page.url()}: ${m.text()}`);
      });
      page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`));
      const shot = (name: string) =>
        page.screenshot({ path: `${SHOTS}${name}.png`, fullPage: true });
      const visit = async (path: string, name?: string) => {
        const r = await page.goto(base + path);
        assert.ok(r && r.status() < 400, `${path} → ${r?.status()}`);
        await a11y(page, path);
        if (name) await shot(name);
      };

      // Sign up and onboard
      await page.goto(`${base}/signup`);
      await a11y(page, 'signup');
      await shot('01-signup');
      await page.fill('input[name=name]', 'Asha Demo');
      await page.fill('input[name=email]', 'asha.e2e@example.test');
      await page.fill('input[name=password]', 'password1234');
      await page.click('button:has-text("Create account")');
      await page.waitForURL('**/login?notice=signup');
      await page.fill('input[name=email]', 'asha.e2e@example.test');
      await page.fill('input[name=password]', 'password1234');
      await page.click('button:has-text("Sign in")');
      await page.waitForURL('**/onboarding');
      await a11y(page, 'onboarding');
      await page.click('button:has-text("Create workspace")'); // missing fields → errors, no workspace
      assert.ok(await page.isVisible('.error-summary'));
      await page.fill('input[name=orgName]', 'Sunrise Dental (demo)');
      await page.check('input[name=acceptTerms]');
      await shot('02-onboarding');
      await page.click('button:has-text("Create workspace")');
      await page.waitForURL('**/app?notice=saved');
      await shot('03-dashboard-empty');

      // Create agent
      await page.click('a:has-text("New agent") >> nth=0');
      await page.fill('input[name=name]', 'Front desk');
      await page.click('button:has-text("Create draft")');
      await page.waitForURL(/\/build\?tab=knowledge/);
      assert.ok(await page.isVisible('text=Draft has unpublished changes'));
      // Add and approve a fact
      await page.click('button:has-text("Add fact")');
      await page.waitForURL(/tab=knowledge/);
      await page.fill('input[name="facts[0][topic]"]', 'hours');
      await page.fill('input[name="facts[0][question]"]', 'What are your opening hours?');
      await page.fill(
        'textarea[name="facts[0][answer]"]',
        'We are open 9 am to 6 pm, Monday to Saturday.',
      );
      await page.click('button:has-text("Approve")');
      await page.waitForURL(/notice=draft_saved/);
      assert.ok(await page.isVisible('text=approved'));
      await a11y(page, 'builder knowledge');
      await shot('04-builder-knowledge');
      // Introduce an undefined variable → blocker shown with field and fix link
      await page.goto(page.url().split('?')[0] + '?tab=conversation');
      const greeting = page.locator('textarea[name="locales[1][greeting]"]');
      await greeting.fill('Hello from {{clinic_address}}');
      await page.click('button:has-text("Save draft")');
      await page.waitForURL(/notice=draft_saved/);
      assert.ok(await page.isVisible('text="{{clinic_address}}" is used but not defined.'));
      await page.click('button:has-text("Preview publish")');
      await page.waitForURL(/publish=preview/);
      assert.ok(await page.isVisible('text=Publishing is blocked'));
      await shot('05-publish-blocked');
      await page
        .locator('textarea[name="locales[1][greeting]"]')
        .fill('Hello, thank you for calling {{business_name}}.');
      await page.click('button:has-text("Save draft")');
      await page.waitForURL(/notice=draft_saved/);

      // Rehearse
      const agentBase = page.url().split('/build')[0];
      await visit(agentBase.replace(base, '') + '/rehearse');
      await page.click('button:has-text("Start rehearsal")');
      await page.waitForURL(/session=/);
      await page.click('button:has-text("Code-switch")');
      await page.waitForLoadState('load');
      await page.fill('textarea[name=text]', 'naa peru Lakshmi');
      await page.click('button:has-text("Send")');
      await page.waitForLoadState('load');
      await page.fill('textarea[name=text]', 'avunu');
      await page.click('button:has-text("Send")');
      await page.waitForLoadState('load');
      assert.ok(await page.isVisible('text=simulated success'));
      assert.ok(
        await page
          .locator('.transcript')
          .innerText()
          .then((t) => /SIM-BK-/.test(t)),
      );
      await page.click('button:has-text("WhatsApp")');
      await page.waitForLoadState('load');
      assert.ok(await page.isVisible("text=I'm not able to send WhatsApp messages"));
      await a11y(page, 'rehearse');
      await shot('06-rehearsal-trace');
      await page.click('button:has-text("Run evaluation on draft")');
      await page.waitForURL(/notice=evaluated/);
      assert.ok(await page.isVisible('text=7 passed'));

      // Publish
      await page.goto(`${agentBase}/build?publish=preview`);
      await shot('07-publish-preview');
      await page.click('button:has-text("Confirm publish v1")');
      await page.waitForURL(/notice=published/);
      assert.ok(await page.isVisible('text=Live calls use v1'));

      // Inbound: number, route, simulated call
      await visit('/app/calling/inbound');
      await page.click('button:has-text("Add simulated number")');
      await page.waitForURL(/number_added/);
      await page.click('button:has-text("Save route")');
      await page.waitForURL(/route_saved/);
      await page.selectOption('select[name=delivery]', 'replay');
      await page.click('button:has-text("Simulate call")');
      await page.waitForLoadState('load');
      assert.ok(await page.isVisible('text=Simulated call finalized.'));
      await shot('08-inbound-simulated');
      await page.click('a:has-text("Open conversation")');
      await page.waitForSelector('[role=dialog]');
      await a11y(page, 'conversation drawer');
      await shot('09-conversation-drawer');
      await page.keyboard.press('Escape');
      await page.waitForURL((u) => !u.searchParams.has('open'));

      // Results, billing, settings, gated
      for (const [p, n] of [
        ['/app', '10-dashboard'],
        ['/app/results/leads', '11-leads'],
        ['/app/results/performance', '12-performance'],
        ['/app/billing', '13-billing'],
        ['/app/settings?tab=connections', '14-settings-connections'],
        ['/app/calling/instant?tab=sources', null],
        ['/app/campaigns', '15-gated-campaigns'],
        [`${agentBase.replace(base, '')}/history`, '16-history'],
        ['/app/settings?tab=compliance', null],
        ['/app/support', null],
      ] as Array<[string, string | null]>)
        await visit(p, n ?? undefined);

      // Mobile
      const mobile = await browser.newContext({
        viewport: { width: 390, height: 844 },
        storageState: await context.storageState(),
      });
      const mp = await mobile.newPage();
      mp.on('console', (m) => {
        if (m.type() === 'error') errors.push(`mobile ${mp.url()}: ${m.text()}`);
      });
      await mp.goto(`${base}/app`);
      assert.ok(!(await mp.isVisible('#main-nav')), 'nav collapsed on mobile');
      await mp.click('.rail-toggle');
      assert.ok(await mp.isVisible('#main-nav'));
      await mp.screenshot({ path: `${SHOTS}17-mobile-dashboard-menu.png`, fullPage: true });
      await mp.goto(`${agentBase}/build?tab=knowledge`);
      await mp.screenshot({ path: `${SHOTS}18-mobile-builder.png`, fullPage: true });
      const overflow = await mp.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      assert.equal(overflow, false, 'no horizontal page overflow on mobile');
      await mobile.close();

      // Sign out → protected routes blocked, back button does not reveal data
      await page.goto(`${base}/app`);
      await page.click('button:has-text("Sign out")');
      await page.waitForURL('**/login?notice=signed_out');
      await page.goto(`${base}/app/billing`);
      assert.match(page.url(), /\/login\?next=/);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  },
);
