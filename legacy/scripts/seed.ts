/**
 * Deterministic synthetic demo data. Every company, person and number is fictional.
 * Usage: SEED_PASSWORD='choose-a-local-password1' npm run seed
 */
import { randomBytes } from 'node:crypto';
import { createContext } from '../src/app.ts';
import * as agents from '../src/domain/agents.ts';
import * as auth from '../src/domain/auth.ts';
import type { Actor } from '../src/domain/context.ts';
import * as inbound from '../src/domain/inbound.ts';
import * as instant from '../src/domain/instant.ts';
import * as orgs from '../src/domain/orgs.ts';
import * as reh from '../src/domain/rehearsals.ts';
import { workerTick } from '../src/domain/worker.ts';

const email = process.env.SEED_EMAIL ?? 'owner@sunrise-demo.test';
const password = process.env.SEED_PASSWORD ?? `Demo-${randomBytes(6).toString('hex')}1`;
const ctx = createContext();

const existing = ctx.db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', email);
if (existing) {
  process.stdout.write(`Seed user ${email} already exists; nothing to do.\n`);
  process.exit(0);
}
const u = await auth.signup(ctx, { name: 'Demo Owner', email, password });
const { orgId } = orgs.createOrganization(ctx, u.userId!, {
  orgName: 'Sunrise Dental Clinic (demo)',
  businessType: 'clinic',
  country: 'IN',
  timezone: 'Asia/Kolkata',
  acceptTerms: true,
  creationKey: 'seed-sunrise-demo',
});
const actor: Actor = { userId: u.userId!, orgId, role: 'owner', source: 'system' };
// Open every day so the simulator answers whenever you try it.
const allDay: Array<[string, string]> = [['00:00', '23:59']];
orgs.updateSettings(
  ctx,
  actor,
  {
    name: 'Sunrise Dental Clinic (demo)',
    timezone: 'Asia/Kolkata',
    retentionDays: 90,
    recordingPolicy: 'off',
    recentContactHours: 24,
    dailyOutboundCap: 20,
    spendAlertPaise: 20000,
    hardLimitPaise: 40000,
  },
  { mon: allDay, tue: allDay, wed: allDay, thu: allDay, fri: allDay, sat: allDay, sun: allDay },
);

const a = agents.createAgent(ctx, actor, {
  name: 'Front desk',
  purpose: 'inbound_receptionist',
  businessName: 'Sunrise Dental Clinic',
  locales: ['te-IN', 'en-IN'],
});
const v = agents.getAgent(ctx, actor, a.id);
v.draft.modes.instant = true;
v.draft.facts = [
  {
    id: 'hours',
    topic: 'hours timings',
    question: 'What are your opening hours timings?',
    answer: 'We are open Monday to Saturday, 9 am to 6 pm. Closed on Sundays.',
    status: 'approved',
  },
  {
    id: 'loc',
    topic: 'location address',
    question: 'Where is the clinic located? What is the address?',
    answer: 'We are at 12 Lake View Road, Madhapur, Hyderabad (synthetic demo address).',
    status: 'approved',
  },
  {
    id: 'clean',
    topic: 'cleaning price',
    question: 'How much does teeth cleaning cost?',
    answer: 'Teeth cleaning is ₹800 per visit (demo price).',
    status: 'approved',
  },
  {
    id: 'te-hours',
    topic: 'సమయం',
    question: 'క్లినిక్ సమయాలు ఏమిటి?',
    answer: 'మేము సోమవారం నుండి శనివారం వరకు ఉదయం 9 నుండి సాయంత్రం 6 వరకు తెరిచి ఉంటాము.',
    status: 'approved',
  },
  {
    id: 'xray',
    topic: 'x-ray',
    question: 'Do you do dental x-rays?',
    answer: 'Pending confirmation from the clinic.',
    status: 'draft',
  },
];
v.draft.rules = [
  {
    id: 'r1',
    text: 'Never give medical advice; offer an appointment instead.',
    status: 'approved',
  },
];
agents.saveDraft(ctx, actor, a.id, v.draft, v.draft_revision);
const p = agents.publishPreview(ctx, actor, a.id);
agents.publish(ctx, actor, a.id, {
  confirm: true,
  previewToken: p.previewToken,
  note: 'Initial demo version',
});

const num = inbound.addSimulatedNumber(ctx, actor, 'Front desk line');
const routeId = inbound.upsertRoute(ctx, actor, {
  phoneNumberId: num.id,
  agentId: a.id,
  enabled: true,
  respectBusinessHours: true,
  fallback: 'take_message',
  maxConcurrent: 2,
});
await inbound.simulateInboundCall(ctx, actor, {
  routeId,
  delivery: 'normal',
  language: 'te-IN',
  calendarScenario: 'normal',
});
await inbound.simulateInboundCall(ctx, actor, {
  routeId,
  delivery: 'replay',
  language: 'en-IN',
  calendarScenario: 'normal',
});

const src = instant.createLeadSource(ctx, actor, { name: 'Website enquiry form', agentId: a.id });
instant.sendSourceTestEvent(ctx, actor, src.id, {
  name: 'Anil (synthetic)',
  phone: '+919000000011',
  consent: true,
  eventId: 'seed-1',
});
instant.sendSourceTestEvent(ctx, actor, src.id, {
  name: 'No consent (synthetic)',
  phone: '+919000000012',
  consent: false,
  eventId: 'seed-2',
});
await workerTick(ctx, 'seed');

const rid = reh.createRehearsal(ctx, actor, a.id, {
  source: 'draft',
  channel: 'text',
  scenario: 'normal',
});
await reh.rehearsalTurn(ctx, actor, rid, { text: 'What are your opening hours?' });
await reh.runEvaluation(ctx, actor, a.id);

process.stdout.write(
  `Seeded synthetic workspace.\n  Sign in: ${email}\n  Password: ${process.env.SEED_PASSWORD ? '(from SEED_PASSWORD)' : password}\n  Note: set APP_SECRET_KEY before seeding, or stored simulator secrets will not decrypt after restart.\n`,
);
ctx.db.close();
