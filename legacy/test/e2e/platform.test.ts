/**
 * Browser E2E for platform workflows: teach-from-text, contact import, campaign launch,
 * developer key + webhook endpoint, leads pipeline, settings tabs. A11y heuristics on each
 * page and no console errors. Screenshots to docs/screenshots.
 */
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { after, before, test } from 'node:test';
import * as agents from '../../src/domain/agents.ts';
import { startServer, testCtx } from '../helpers.ts';
import { a11y, chromiumPath } from './util.ts';

let pw: typeof import('playwright-core') | null = null;
try {
  pw = await import('playwright-core');
} catch {
  pw = null;
}
const SHOTS = new URL('../../../docs/screenshots/', import.meta.url).pathname;
mkdirSync(SHOTS, { recursive: true });
const { ctx } = testCtx();
ctx.config.allowPrivateEgress = true; // webhook form test uses a non-routable example host
let base = '';
let close: () => Promise<void>;
before(async () => ({ base, close } = await startServer(ctx)));
after(async () => close());

test(
  'platform workflows in a real browser',
  { skip: !pw ? 'playwright-core not installed' : false, timeout: 120_000 },
  async () => {
    const browser = await pw!.chromium.launch({ executablePath: chromiumPath() });
    const errors: string[] = [];
    try {
      const page = await (
        await browser.newContext({ viewport: { width: 1440, height: 960 } })
      ).newPage();
      const expected = /Failed to load resource: the server responded with a status of 40[01]/;
      page.on('console', (m) => {
        if (m.type() === 'error' && !expected.test(m.text()))
          errors.push(`${page.url()}: ${m.text()}`);
      });
      page.on('pageerror', (e) => errors.push(e.message));
      const shot = (n: string) => page.screenshot({ path: `${SHOTS}${n}.png`, fullPage: true });

      await page.goto(`${base}/signup`);
      await page.fill('input[name=name]', 'Ravi Demo');
      await page.fill('input[name=email]', 'ravi.e2e@example.test');
      await page.fill('input[name=password]', 'password1234');
      await page.click('button:has-text("Create account")');
      await page.fill('input[name=email]', 'ravi.e2e@example.test');
      await page.fill('input[name=password]', 'password1234');
      await page.click('button:has-text("Sign in")');
      await page.waitForURL('**/onboarding');
      await page.fill('input[name=orgName]', 'Lakeview Clinic (demo)');
      await page.check('input[name=acceptTerms]');
      await page.click('button:has-text("Create workspace")');
      await page.waitForURL('**/app?notice=saved');

      // New agent with business brief → drafted facts/rules
      await page.goto(`${base}/app/agents/new`);
      await page.fill('input[name=name]', 'Lakeview desk');
      await page.check('input[value="te-IN"]').catch(() => {});
      await page.fill(
        'textarea[name=brief]',
        'We are open 9 am to 6 pm, Monday to Saturday. Cleaning costs ₹800 per visit. Never give medical advice on the phone.',
      );
      await page.click('button:has-text("Create draft")');
      await page.waitForURL(/tab=knowledge/);
      assert.ok(await page.isVisible('text=drafted from your brief'));
      await a11y(page, 'knowledge with drafts');
      await page.fill(
        'textarea[name=text]',
        'Parking is available behind the building. Always confirm the caller name before booking.',
      );
      await page.click('button:has-text("Suggest facts and rules")');
      await page.waitForSelector('text=Review what the agent learned');
      await shot('19-teach-review');
      await page.click('button:has-text("Add selected as drafts")');
      await page.waitForURL(/notice=draft_saved/);
      const agentId = page.url().split('/agents/')[1].split('/')[0];
      // approve all facts/rules and enable outbound via domain service for speed, then publish via UI
      const owner = ctx.db.get<{ user_id: string; org_id: string }>(
        "SELECT user_id, org_id FROM org_members WHERE role = 'owner' ORDER BY created_at DESC LIMIT 1",
      )!;
      const actor = {
        userId: owner.user_id,
        orgId: owner.org_id,
        role: 'owner' as const,
        source: 'web' as const,
      };
      const a = agents.getAgent(ctx, actor, agentId);
      a.draft.facts.forEach((f) => (f.status = 'approved'));
      a.draft.rules.forEach((r) => (r.status = 'approved'));
      a.draft.modes.instant = true;
      agents.saveDraft(ctx, actor, agentId, a.draft, a.draft_revision);
      await page.goto(`${base}/app/agents/${agentId}/build?publish=preview`);
      await page.click('button:has-text("Confirm publish v1")');
      await page.waitForURL(/notice=published/);

      // Contacts: create list, import CSV with consent, preview then commit
      await page.goto(`${base}/app/contacts`);
      await a11y(page, 'contacts');
      await page.fill('input[name=name]', 'Recall January');
      await page.click('button:has-text("Create list")');
      await page.waitForURL(/list=/);
      await page.click('a:has-text("CSV")');
      const now = ctx.clock.now().toISOString();
      await page.fill(
        '#csvtext',
        `name,phone,consent_text,consent_captured_at\nAsha,9100000101,I agree to receive appointment calls,${now}\nBharat,9100000102,I agree to receive appointment calls,${now}\nDup,9100000101,,\nBad,123,,\nNo consent,9100000104,,`,
      );
      await page.click('button:has-text("Preview import")');
      await page.waitForSelector('text=Import preview');
      await a11y(page, 'import preview');
      await shot('20-import-preview');
      await page.click('button:has-text("Add 3 contact(s)")');
      await page.waitForURL(/notice=saved/);
      assert.ok(await page.isVisible('text=None — will be skipped'));

      // Campaign: draft → launch review → launch
      await page.goto(`${base}/app/campaigns?new=1`);
      await a11y(page, 'campaign form');
      await page.fill('input[name=name]', 'January recall');
      const listOpt = await page.locator('select[name=listId] option').nth(1).getAttribute('value');
      await page.selectOption('select[name=listId]', listOpt!);
      for (const d of ['sun']) await page.check(`input[name="config[days]"][value="${d}"]`);
      await page.fill('input[name="config[windowStart]"]', '00:00');
      await page.fill('input[name="config[windowEnd]"]', '23:59');
      await page.click('button:has-text("Create draft")');
      await page.waitForURL(/open=/);
      assert.ok(await page.isVisible('text=Launch review'));
      await a11y(page, 'campaign review');
      await shot('21-campaign-review');
      if (!(await page.isVisible('input[name=consentAttested]'))) {
        const cid = new URL(page.url()).searchParams.get('open')!;
        const { previewCampaign } = await import('../../src/domain/campaigns.ts');
        throw new Error(
          'launch form missing: ' +
            JSON.stringify(previewCampaign(ctx, actor, cid).prerequisites.filter((x) => !x.ok)),
        );
      }
      await page.check('input[name=consentAttested]');
      await page.click('button:has-text("Launch campaign")');
      await page.waitForURL(/notice=saved/);
      assert.ok(await page.isVisible('text=Launched: 2 call(s) queued, 1 skipped.'));

      // Developers: key + webhook endpoint
      await page.goto(`${base}/app/developers?tab=keys`);
      await a11y(page, 'developer keys');
      await page.fill('input[name=name]', 'Reporting');
      await page.click('button:has-text("Create key")');
      await page.waitForSelector('#new-key');
      assert.match((await page.textContent('#new-key')) ?? '', /^cvk_/);
      await shot('22-developer-key');
      await page.goto(`${base}/app/developers?tab=webhooks`);
      await page.fill('input[name=url]', 'https://hooks.example.invalid/codify');
      await page.click('button:has-text("Add endpoint")');
      await page.waitForSelector('#wh-secret');
      await a11y(page, 'webhooks');
      await shot('23-webhooks');
      for (const [p, n] of [
        ['/app/developers?tab=apps', '24-mcp'],
        ['/app/developers?tab=docs', null],
        ['/app/results/leads?view=pipeline', '25-leads-pipeline'],
        ['/app/settings?tab=credentials', null],
        ['/app/settings?tab=preferences', null],
        ['/app/settings?tab=callers', null],
        ['/app/settings?tab=profile', null],
        ['/app/billing', '26-billing'],
        ['/app/results/performance?range=30', null],
      ] as Array<[string, string | null]>) {
        const r = await page.goto(base + p);
        assert.ok(r && r.status() < 400, p);
        await a11y(page, p);
        if (n) await shot(n);
      }
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  },
);
