import type { AuthState } from '../domain/auth.ts';
import { csrfField } from './components.ts';
import { h, raw, type Safe } from './html.ts';
import { icon, wordmark } from './icons.ts';

export interface ShellOpts {
  title: string;
  active: string;
  auth: AuthState;
  csrf: string;
  memberships: Array<{ org_id: string; name: string; role: string }>;
  alertCount: number;
  body: Safe;
  drawer?: Safe;
  query?: string;
}

const NAV: Array<{
  group: string;
  items: Array<{ key: string; label: string; href: string; icon: string; tag?: string }>;
}> = [
  {
    group: 'Workspace',
    items: [
      { key: 'dashboard', label: 'Dashboard', href: '/app', icon: 'home' },
      { key: 'agents', label: 'Agents', href: '/app/agents', icon: 'agent' },
    ],
  },
  {
    group: 'Calling',
    items: [
      { key: 'inbound', label: 'Inbound', href: '/app/calling/inbound', icon: 'phoneIn' },
      { key: 'instant', label: 'Instant', href: '/app/calling/instant', icon: 'bolt' },
      {
        key: 'campaigns',
        label: 'Campaigns',
        href: '/app/campaigns',
        icon: 'megaphone',
        tag: 'P2',
      },
      { key: 'contacts', label: 'Contacts', href: '/app/contacts', icon: 'users', tag: 'P2' },
    ],
  },
  {
    group: 'Results',
    items: [
      {
        key: 'conversations',
        label: 'Conversations',
        href: '/app/results/conversations',
        icon: 'chat',
      },
      { key: 'leads', label: 'Leads', href: '/app/results/leads', icon: 'list' },
      { key: 'performance', label: 'Performance', href: '/app/results/performance', icon: 'chart' },
    ],
  },
  {
    group: 'Account',
    items: [
      { key: 'billing', label: 'Billing', href: '/app/billing', icon: 'wallet' },
      { key: 'settings', label: 'Settings', href: '/app/settings', icon: 'settings' },
      { key: 'developers', label: 'Developers', href: '/app/developers', icon: 'code', tag: 'P2' },
      { key: 'support', label: 'Support', href: '/app/support', icon: 'help' },
    ],
  },
];

export function doc(
  title: string,
  body: Safe,
  opts: { bodyClass?: string; csrf?: string } = {},
): string {
  return h`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Codify Voice</title>
<meta name="color-scheme" content="light">
${opts.csrf ? h`<meta name="csrf-token" content="${opts.csrf}">` : ''}
<link rel="stylesheet" href="/assets/tokens.css">
<link rel="stylesheet" href="/assets/app.css">
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<script src="/assets/app.js" defer></script>
</head>
<body class="${opts.bodyClass ?? ''}">
<a class="skip-link" href="#main">Skip to content</a>
${body}
</body>
</html>`.value;
}

function nav(active: string): Safe {
  return h`<nav class="rail-nav" id="main-nav" aria-label="Main">${NAV.map(
    (g) =>
      h`<p class="rail-group">${g.group}</p><ul>${g.items.map(
        (i) =>
          h`<li><a href="${i.href}"${raw(i.key === active ? ' aria-current="page" class="active"' : '')}>${icon(i.icon)}<span>${i.label}</span>${i.tag ? h`<span class="rail-tag" title="Not available yet">${i.tag}</span>` : ''}</a></li>`,
      )}</ul>`,
  )}</nav>`;
}

export function shell(o: ShellOpts): string {
  const a = o.auth;
  const switcher =
    o.memberships.length > 1
      ? h`<form method="post" action="/app/switch-workspace" class="ws-switch">${csrfField(o.csrf)}<label class="sr-only" for="ws-select">Active workspace</label><select id="ws-select" name="orgId" data-autosubmit>${o.memberships.map((m) => h`<option value="${m.org_id}"${raw(m.org_id === a.orgId ? ' selected' : '')}>${m.name}</option>`)}</select><noscript><button class="btn btn-secondary" type="submit">Switch</button></noscript></form>`
      : h`<p class="ws-name"><span class="sr-only">Workspace: </span>${a.orgName ?? ''}</p>`;
  const body = h`<div class="app">
<aside class="rail" aria-label="Sidebar">
  <a class="rail-brand" href="/app">${wordmark()}<span class="sr-only">Codify Voice home</span></a>
  <button class="btn btn-ghost rail-toggle" type="button" aria-expanded="false" aria-controls="main-nav">${icon('menu')}<span>Menu</span></button>
  ${nav(o.active)}
</aside>
<div class="main-col">
  <header class="topbar">
    <div class="topbar-left">${switcher}<span class="env-pill" title="All calls, numbers and money in this build are simulated">${icon('play', 'icon-sm')}Simulation mode</span></div>
    <form class="search" role="search" action="/app/search" method="get"><label class="sr-only" for="q">Search</label>${icon('search')}<input id="q" name="q" type="search" placeholder="Search agents, leads, pages  ( / )" value="${o.query ?? ''}" autocomplete="off"></form>
    <div class="topbar-right">
      <a class="alerts-link" href="/app#alerts">${icon('alert')}<span>${o.alertCount}</span><span class="sr-only"> items need attention</span></a>
      <span class="user-chip" title="${a.email}">${a.name} · ${a.role ?? ''}</span>
      <form method="post" action="/logout">${csrfField(o.csrf)}<button class="btn btn-ghost" type="submit">${icon('logout')}<span>Sign out</span></button></form>
    </div>
  </header>
  <main id="main" class="content" tabindex="-1">${o.body}</main>
</div>
</div>
${o.drawer ?? ''}`;
  return doc(o.title, body, { csrf: o.csrf });
}

export function authLayout(title: string, body: Safe): string {
  return doc(
    title,
    h`<div class="auth">
  <main id="main" class="auth-form" tabindex="-1">${wordmark()}${body}</main>
  <aside class="auth-panel" aria-hidden="true">
    <div class="auth-panel-inner">
      <svg viewBox="0 0 320 120" class="auth-wave" focusable="false">
        ${raw(
          Array.from({ length: 28 }, (_, i) => {
            const hgt =
              12 + Math.round(40 * Math.abs(Math.sin(i * 0.55)) + 18 * Math.abs(Math.sin(i * 1.7)));
            return `<rect x="${8 + i * 11}" y="${60 - hgt / 2}" width="5" height="${hgt}" rx="2.5" fill="${i === 13 || i === 14 ? 'var(--brand-orange)' : 'var(--text-inverse-muted)'}"/>`;
          }).join(''),
        )}
      </svg>
      <p class="auth-panel-title">Voice agents for Indian businesses, in Telugu and English.</p>
      <p class="auth-panel-sub">Build, rehearse and publish. Every call here is simulated until telephony is verified.</p>
    </div>
  </aside>
</div>`,
  );
}
