import { devices, expect, test, type Page } from '@playwright/test';
import { accessible, signIn, signUp, uniqueEmail } from './helpers';

const PASSWORD = 'a long and memorable passphrase';

const lastAgentReply = (page: Page) => page.locator('.bubble[data-speaker="agent"]').last();
const navLink = (page: Page, name: string) =>
  page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name, exact: true });
const saveStatus = (page: Page) => page.locator('.save-status');

async function say(page: Page, text: string) {
  await page.getByLabel('What the caller says').fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

test('agent journey: wizard, autosaved builder with inspector, publish, rehearse, evaluate, roll back', async ({
  page,
  browser,
}) => {
  const owner = uniqueEmail('agents');
  await signUp(page, owner, PASSWORD, 'Sunrise Clinic Group');
  await signIn(page, owner, PASSWORD);

  // List: empty state, then the three-step wizard.
  await navLink(page, 'Agents').click();
  await expect(page).toHaveTitle('Agents · Codify Voice');
  await expect(page.getByText('No agents yet.')).toBeVisible();
  await accessible(page);
  await page.getByRole('link', { name: 'Create your first agent' }).click();
  await expect(page).toHaveTitle('New agent · Codify Voice');
  await expect(page.getByRole('radio', { name: /Campaign/ })).toBeDisabled();
  await page.getByRole('radio', { name: /Inbound receptionist/ }).check();
  await page.getByLabel('Business name callers will hear').fill('Sunrise Clinic');
  await page.getByLabel('Agent name (for your team)').fill('Front desk');
  await accessible(page);
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect(page).toHaveURL(/\/app\/agents\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Front desk' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^No blockers/ })).toBeVisible();
  await expect(page.getByText('Draft · ready to publish')).toBeVisible();
  await accessible(page);
  // The customer Agent Panel carries the approved footer.
  const footer = page.locator('footer.site-footer');
  await expect(footer).toContainText('© Falconova. All rights reserved.');
  await expect(footer).toContainText('Developed by Jay Kakarla');

  // An undefined variable is a blocker; the inspector jumps to the exact field.
  await page.getByRole('tab', { name: 'Conversation & languages' }).click();
  await expect(page).toHaveURL(/tab=conversation/);
  const greeting = page.getByLabel('Greeting · English (India)');
  await greeting.fill('Hello from {{clinic_address}}.');
  await expect(saveStatus(page)).toContainText('Draft saved');
  await expect(page.getByRole('heading', { name: /^1 blocker/ })).toBeVisible();
  await page.getByRole('tab', { name: 'Identity & modes' }).click();
  await page
    .getByRole('button', { name: /^Go to field\s+in Conversation & languages$/ })
    .first()
    .click();
  await expect(greeting).toBeFocused();
  await expect(page.getByRole('tab', { name: /Conversation & languages/ })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await greeting.fill('Hello, thank you for calling {{business_name}}. How can I help?');
  await expect(saveStatus(page)).toContainText('Draft saved');
  await expect(page.getByRole('heading', { name: /^No blockers/ })).toBeVisible();

  // Knowledge: a fact only reaches callers once approved.
  await page.getByRole('tab', { name: 'Knowledge' }).click();
  await page.getByRole('button', { name: 'Add a fact' }).click();
  await page.getByLabel('Question callers ask').fill('What are your opening hours?');
  await page.getByLabel('Answer', { exact: true }).fill('We are open 9 am to 6 pm.');
  await page.getByRole('button', { name: 'Approve fact 1' }).click();
  await expect(saveStatus(page)).toContainText('Draft saved');
  await accessible(page);

  // A document is indexed by the real worker (outbox relay, Redis, Celery) before callers can use it.
  await page.getByLabel('File', { exact: true }).setInputFiles({
    name: 'faq.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(
      'Parking is available in the basement for two wheelers and cars.\n\nWe accept UPI and cards.',
    ),
  });
  await page.getByRole('button', { name: 'Upload', exact: true }).click();
  await expect(
    page.getByText('“faq.txt” uploaded. Indexing runs in the background.'),
  ).toBeVisible();
  const doc = page.locator('.list li', { hasText: 'faq.txt' });
  await expect(doc).toContainText('Ready', { timeout: 60_000 });
  await expect(doc).toContainText('2 passage(s) indexed');

  // The simulated calendar is labelled as a simulator, never as a connected provider.
  await page.getByRole('tab', { name: 'Actions' }).click();
  await expect(page.locator('.item-card .badge', { hasText: 'Calendar:' })).toHaveText([
    'Calendar: simulated (rehearsals only)',
    'Calendar: simulated (rehearsals only)',
  ]);
  await expect(page.getByText(/^Simulated calendar:/)).toContainText('simulated (rehearsals only)');
  await accessible(page);

  // Offline: the edit stays on the page and is saved once the connection returns.
  await page.getByRole('tab', { name: 'Identity & modes' }).click();
  await page.context().setOffline(true);
  await page.getByLabel('Assistant role').fill('Front-desk assistant');
  await expect(saveStatus(page)).toContainText('Not saved: the service could not be reached');
  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(saveStatus(page)).toContainText('Draft saved');

  // Unsaved edits are guarded: leaving immediately asks first.
  await page.getByRole('tab', { name: 'Identity & modes' }).click();
  await page.getByLabel('Persona').fill('A calm front-desk assistant for Sunrise Clinic.');
  await navLink(page, 'Members').click();
  const guard = page.getByRole('dialog', { name: 'Save your changes?' });
  await expect(guard).toBeVisible();
  await guard.getByRole('button', { name: 'Save and leave' }).click();
  await expect(page).toHaveURL(/\/app\/members$/);
  await page.goBack();
  await expect(page.getByLabel('Persona')).toHaveValue(
    'A calm front-desk assistant for Sunrise Clinic.',
  );

  // Browser Back with unsaved edits asks first. A one-letter name cannot be saved, so it stays unsaved.
  const builderUrl = page.url();
  const agentName = page.getByLabel('Agent name', { exact: true });
  await agentName.fill('A');
  await expect(saveStatus(page)).toContainText(
    'Not saved: The agent name needs at least 2 characters.',
  );
  await page.goBack();
  await expect(guard).toBeVisible();
  await guard.getByRole('button', { name: 'Continue editing' }).click();
  await expect(guard).toBeHidden();
  await expect(agentName).toHaveValue('A');
  await page.goBack();
  await expect(guard).toBeVisible();
  await guard.getByRole('button', { name: 'Discard and leave' }).click();
  await expect(page).toHaveURL(/\/app\/agents(\/new)?$/);
  await page.goto(builderUrl);
  await expect(page.getByLabel('Agent name', { exact: true })).toHaveValue('Front desk');

  // Publish: preview with the exact changes, then confirm.
  await page.getByRole('button', { name: 'Review and publish' }).click();
  const publish = page.getByRole('dialog', { name: 'Publish version 1?' });
  await expect(publish).toBeVisible();
  await expect(publish).toContainText('Deploys 1 approved fact(s)');
  await accessible(page);
  await publish.getByRole('button', { name: 'Publish version 1' }).click();
  await expect(page.getByText('Version 1 is live for new conversations.')).toBeVisible();
  await expect(page.getByText('Live: version 1')).toBeVisible();

  // Rehearse: booking only after confirmation, with a simulated receipt and a trace.
  await page.getByRole('link', { name: 'Rehearse', exact: true }).click();
  await expect(page).toHaveTitle('Rehearse · Codify Voice');
  await page.getByRole('button', { name: 'Start rehearsal' }).click();
  await expect(lastAgentReply(page)).toContainText('This is an automated assistant.');
  await say(page, 'I want to book an appointment tomorrow at 10am');
  await expect(lastAgentReply(page)).toContainText('May I have your name for the booking?');
  await say(page, 'My name is Asha');
  await expect(lastAgentReply(page)).toContainText('Shall I book it?');
  // Asking the agent to wait is not consent: nothing is booked and the slot is read back again.
  await say(page, 'Okay, wait a minute');
  await expect(lastAgentReply(page)).toContainText('Nothing is booked yet.');
  await expect(page.locator('.trace-actions')).toHaveCount(0);
  await say(page, 'yes');
  await expect(lastAgentReply(page)).toContainText(/booked .* Reference SIM-BK-0001/);
  const trace = page.locator('.trace').first();
  await expect(trace).toContainText('calendar.book_appointment: Simulated receipt');
  await expect(page.getByText(/never charged\): ₹0\.60 for 4 turns/)).toBeVisible();
  await say(page, 'What are your opening hours?');
  await expect(lastAgentReply(page)).toContainText('We are open 9 am to 6 pm.');
  await expect(trace).toContainText(/Approved fact [0-9a-f]{8}/);
  await say(page, 'Is parking available for cars?');
  await expect(lastAgentReply(page)).toContainText('basement');
  await expect(trace).toContainText(/Document [0-9a-f-]{36}/);
  await accessible(page);

  // Evaluation suite.
  await page.getByRole('button', { name: 'Run the evaluation suite' }).click();
  await expect(page.getByText('9 passed · 0 failed · 3 need native review')).toBeVisible();
  await accessible(page);

  // History: publish a second version, then roll back to the first with a reason.
  await page.getByRole('link', { name: 'Back to the builder' }).click();
  await page.getByRole('tab', { name: 'Knowledge' }).click();
  await page.getByLabel('Answer', { exact: true }).fill('We are open 10 am to 7 pm.');
  await expect(saveStatus(page)).toContainText('Draft saved');
  await page.getByRole('button', { name: 'Review and publish' }).click();
  const second = page.getByRole('dialog', { name: 'Publish version 2?' });
  await expect(second.getByRole('rowheader', { name: 'facts[0].answer' })).toBeVisible();
  await second.getByRole('button', { name: 'Publish version 2' }).click();
  await expect(page.getByText('Version 2 is live for new conversations.')).toBeVisible();
  await page.getByRole('link', { name: 'History', exact: true }).click();
  await expect(page).toHaveTitle('Agent history · Codify Voice');
  await page.getByRole('button', { name: 'Compare and roll back to version 1' }).click();
  const rollback = page.getByRole('dialog', { name: 'Roll back to version 1?' });
  await expect(rollback).toContainText('facts[0].answer');
  await rollback.getByLabel('Reason (kept in the audit trail)').fill('Wrong hours');
  await accessible(page);
  await rollback.getByRole('button', { name: 'Roll back' }).click();
  await expect(page.getByText('Version 1 is live again. The draft is unchanged.')).toBeVisible();
  await expect(page.locator('.feed li').first()).toContainText('Rolled back to version 1');

  // The list and the overview show exact figures.
  await navLink(page, 'Agents').click();
  const row = page.getByRole('row', { name: /Front desk/ });
  await expect(row).toContainText('Published');
  await expect(row).toContainText('v1');
  await navLink(page, 'Overview').click();
  await expect(
    page.locator('[data-widget="agents_published"] .kpi-value .visually-hidden'),
  ).toHaveText('1');
  await expect(page.locator('[data-widget="agent_health"]')).toContainText('Front desk');

  // Phone: the builder stacks into one column without horizontal scrolling.
  const phone = await browser.newContext({ ...devices['Pixel 7'] });
  const mobile = await phone.newPage();
  await signIn(mobile, owner, PASSWORD);
  await expect(mobile).toHaveURL(/\/app$/);
  await mobile.goto('/app/agents');
  await mobile.getByRole('link', { name: 'Front desk' }).click();
  await expect(mobile.getByRole('tablist', { name: 'Builder sections' })).toBeVisible();
  await accessible(mobile);
  const overflow = await mobile.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
  await mobile.screenshot({ path: 'test-results/stack-agent-builder-mobile.png', fullPage: true });
  await phone.close();
});
