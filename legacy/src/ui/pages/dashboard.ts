import type { Dashboard } from '../../domain/dashboard.ts';
import { formatRatio } from '../../domain/metrics.ts';
import {
  alertBox,
  badge,
  card,
  emptyState,
  inr,
  linkButton,
  metric,
  pageHeader,
  statusBadge,
  time,
} from '../components.ts';
import { h, type Safe } from '../html.ts';
import { icon } from '../icons.ts';

export function dashboardPage(d: Dashboard, notice: Safe): Safe {
  const primary = d.agents.find((a) => a.readiness.state !== 'archived');
  const readinessCard = primary
    ? card(
        'Agent readiness',
        h`<p class="metric-value">${primary.name}</p><p>${statusBadge(primary.readiness.state === 'ready' ? 'active' : primary.readiness.state === 'paused' ? 'paused' : 'draft', primary.readiness.label)}</p>
<ul class="checklist">${primary.readiness.checklist.map((c) => h`<li class="${c.done ? 'done' : 'todo'}">${icon(c.done ? 'check' : 'clock')}<a href="${c.href}">${c.label}</a><span class="sr-only">${c.done ? ' (done)' : ' (to do)'}</span></li>`)}</ul>
<div class="btn-row mt-2"><a class="btn btn-secondary" href="/app/agents/${primary.id}/build">Open builder</a><a class="btn btn-secondary" href="/app/agents/${primary.id}/rehearse">Rehearse</a></div>`,
        { variant: 'inverse' },
      )
    : card(
        'Agent readiness',
        h`<p>No agents yet.</p>${linkButton('Create your first agent', '/app/agents/new', 'secondary', 'agent')}`,
        { variant: 'inverse' },
      );

  const m = d.metrics;
  return h`${pageHeader('Dashboard', { subtitle: 'What is ready, what happened, what it cost and what needs attention.', actions: linkButton('New agent', '/app/agents/new', 'primary', 'agent') })}
${notice}
${alertBox('info', 'Simulation mode', 'All calls, numbers and balances below come from the built-in simulator. No real calls are placed and no real money is involved.')}
<div class="grid grid-4 mb-3">
  ${metric('Simulated balance', inr(d.balance.availablePaise), `${inr(d.balance.heldPaise)} reserved · demo credit`, { iconName: 'wallet', href: '/app/billing' })}
  ${metric('Calls (simulated)', String(m.attempted), `${m.connected} connected · connect rate ${formatRatio(m.connectRate)}`, { iconName: 'phoneIn', href: '/app/results/conversations' })}
  ${metric('Booked', String(m.qualifiedConversion.numerator), `of ${m.qualifiedConversion.denominator} connected calls with outcome data`, { iconName: 'check', href: '/app/results/performance' })}
  ${metric('Spend today', inr(d.balance.spentTodayPaise), 'finalized ledger debits', { iconName: 'chart', href: '/app/billing' })}
</div>
<div class="grid grid-3">
  ${readinessCard}
  ${card(
    'Needs attention',
    d.alerts.length
      ? h`<ul class="issue-list" id="alerts">${d.alerts.map((a) => h`<li>${badge(a.level === 'danger' ? 'Action needed' : a.level === 'warning' ? 'Warning' : 'Info', a.level)} <a href="${a.href}">${a.text}</a></li>`)}</ul>`
      : h`<p id="alerts">${badge('All clear', 'success')} Nothing needs attention right now.</p>`,
  )}
  ${card('Setup checklist', h`<ul class="checklist">${d.checklist.map((c) => h`<li class="${c.done ? 'done' : 'todo'}">${icon(c.done ? 'check' : 'clock')}<a href="${c.href}">${c.label}</a><span class="sr-only">${c.done ? ' (done)' : ' (to do)'}</span></li>`)}</ul>`)}
</div>
<div class="grid grid-2 mt-3">
  ${card(
    'Agents',
    d.agents.length
      ? h`<ul class="issue-list">${d.agents.map((a) => h`<li><a href="/app/agents/${a.id}/build"><strong>${a.name}</strong></a> ${statusBadge(a.lifecycle)} <span class="muted">${a.readiness.label}</span></li>`)}</ul>`
      : emptyState(
          'No agents yet',
          'Create an agent to start rehearsing.',
          linkButton('Create agent', '/app/agents/new', 'primary'),
        ),
    { actions: linkButton('All agents', '/app/agents', 'ghost') },
  )}
  ${card(
    'Recent activity',
    d.recent.length
      ? h`<ul class="issue-list">${d.recent.map((r) => h`<li>${time(r.at)} · <a href="${r.href}">${r.label}</a></li>`)}</ul>`
      : emptyState('No activity yet', 'Actions in this workspace will appear here.'),
  )}
</div>`;
}
