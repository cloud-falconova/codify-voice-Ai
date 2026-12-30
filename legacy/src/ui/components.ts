import { formatInr } from '../lib/money.ts';
import { h, raw, type Safe } from './html.ts';
import { icon } from './icons.ts';

export type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'accent' | 'sim';

const TONE_ICON: Record<Tone, string> = {
  neutral: 'info',
  success: 'check',
  warning: 'alert',
  danger: 'x',
  info: 'info',
  accent: 'wave',
  sim: 'play',
};

/** Status badge: always icon + text (never color alone). */
export function badge(text: string, tone: Tone = 'neutral'): Safe {
  return h`<span class="badge badge-${tone}">${icon(TONE_ICON[tone], 'icon-sm')}<span>${text}</span></span>`;
}

export const simBadge = () => badge('Simulated', 'sim');

const STATUS_TONE: Record<string, Tone> = {
  draft: 'neutral',
  validated: 'info',
  published: 'info',
  active: 'success',
  paused: 'warning',
  archived: 'neutral',
  verified: 'success',
  unconfigured: 'neutral',
  invalid: 'danger',
  revoked: 'warning',
  validating: 'info',
  ready: 'success',
  indexing: 'info',
  uploaded: 'info',
  failed: 'danger',
  removed: 'neutral',
  queued: 'info',
  eligible: 'info',
  leased: 'info',
  dialing: 'info',
  connected: 'info',
  completed: 'success',
  no_answer: 'warning',
  busy: 'warning',
  canceled: 'neutral',
  blocked: 'danger',
  finalized: 'success',
  ringing: 'info',
  answered: 'info',
  conversation: 'info',
  terminated: 'neutral',
  finalizing: 'info',
  succeeded: 'success',
  simulated: 'sim',
  unknown: 'warning',
  denied: 'danger',
  requested: 'info',
  executing: 'info',
  policy_checked: 'info',
  booked: 'success',
  callback: 'info',
  opted_out: 'warning',
  completed_no_outcome: 'neutral',
  not_connected: 'warning',
  qualified: 'success',
  unqualified: 'neutral',
  contacted: 'info',
  new: 'info',
  do_not_call: 'warning',
  open: 'info',
  done: 'success',
  received: 'info',
  in_review: 'info',
  rejected: 'danger',
};

export function statusBadge(status: string, label?: string): Safe {
  const tone = STATUS_TONE[status] ?? 'neutral';
  const text =
    label ??
    (status === 'active'
      ? 'live'
      : status === 'simulated'
        ? 'simulated success'
        : status.replace(/_/g, ' '));
  return badge(text, tone);
}

export function button(
  label: string | Safe,
  opts: {
    variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
    type?: string;
    name?: string;
    value?: string;
    disabled?: boolean;
    disabledReason?: string;
    icon?: string;
    formaction?: string;
    confirm?: string;
  } = {},
): Safe {
  const v = opts.variant ?? 'secondary';
  const reasonId = opts.disabledReason ? `r-${Math.random().toString(36).slice(2, 8)}` : '';
  return h`<button class="btn btn-${v}" type="${opts.type ?? 'submit'}"${raw(opts.name ? ` name="${opts.name}"` : '')}${raw(opts.value !== undefined ? h` value="${opts.value}"`.value : '')}${raw(opts.formaction ? h` formaction="${opts.formaction}"`.value : '')}${raw(opts.confirm ? h` data-confirm="${opts.confirm}"`.value : '')}${raw(opts.disabled ? ' disabled aria-disabled="true"' : '')}${raw(reasonId ? ` aria-describedby="${reasonId}"` : '')}>${opts.icon ? icon(opts.icon) : ''}<span>${label}</span></button>${opts.disabledReason ? h`<span class="disabled-reason" id="${reasonId}">${opts.disabledReason}</span>` : ''}`;
}

export function linkButton(
  label: string,
  href: string,
  variant: 'primary' | 'secondary' | 'ghost' = 'secondary',
  iconName?: string,
): Safe {
  return h`<a class="btn btn-${variant}" href="${href}">${iconName ? icon(iconName) : ''}<span>${label}</span></a>`;
}

export function csrfField(token: string): Safe {
  return h`<input type="hidden" name="_csrf" value="${token}">`;
}

export interface FieldOpts {
  label: string;
  name: string;
  value?: string | number | null;
  type?: string;
  required?: boolean;
  hint?: string;
  error?: string;
  placeholder?: string;
  autocomplete?: string;
  min?: number;
  max?: number;
  maxlength?: number;
  rows?: number;
  options?: Array<[string, string]> | Array<{ value: string; label: string; disabled?: boolean }>;
  checked?: boolean;
  lang?: string;
  readonly?: boolean;
  inputmode?: string;
}

let fieldSeq = 0;
export function field(o: FieldOpts): Safe {
  const id = `f-${o.name.replace(/[^a-zA-Z0-9]/g, '-')}-${++fieldSeq}`;
  const describedBy = [o.hint ? `${id}-hint` : '', o.error ? `${id}-err` : '']
    .filter(Boolean)
    .join(' ');
  const common = raw(
    [
      `id="${id}"`,
      h`name="${o.name}"`.value,
      o.required ? 'required aria-required="true"' : '',
      o.error ? 'aria-invalid="true"' : '',
      describedBy ? `aria-describedby="${describedBy}"` : '',
      o.placeholder ? h`placeholder="${o.placeholder}"`.value : '',
      o.autocomplete ? h`autocomplete="${o.autocomplete}"`.value : '',
      o.maxlength ? `maxlength="${o.maxlength}"` : '',
      o.lang ? h`lang="${o.lang}"`.value : '',
      o.readonly ? 'readonly' : '',
      o.inputmode ? h`inputmode="${o.inputmode}"`.value : '',
    ]
      .filter(Boolean)
      .join(' '),
  );
  let control: Safe;
  if (o.type === 'textarea')
    control = h`<textarea ${common} rows="${o.rows ?? 4}">${o.value ?? ''}</textarea>`;
  else if (o.type === 'select') {
    const opts = (o.options ?? []).map((x) =>
      Array.isArray(x) ? { value: x[0], label: x[1], disabled: false } : x,
    );
    control = h`<select ${common}>${opts.map((x) => h`<option value="${x.value}"${raw(String(o.value ?? '') === x.value ? ' selected' : '')}${raw(x.disabled ? ' disabled' : '')}>${x.label}</option>`)}</select>`;
  } else if (o.type === 'checkbox') {
    return h`<div class="field field-check${o.error ? ' has-error' : ''}"><input type="checkbox" ${common} value="on"${raw(o.checked ? ' checked' : '')}><label for="${id}">${o.label}</label>${o.hint ? h`<p class="hint" id="${id}-hint">${o.hint}</p>` : ''}${o.error ? h`<p class="field-error" id="${id}-err">${icon('alert', 'icon-sm')}${o.error}</p>` : ''}</div>`;
  } else
    control = h`<input type="${o.type ?? 'text'}" ${common} value="${o.value ?? ''}"${raw(o.min !== undefined ? ` min="${o.min}"` : '')}${raw(o.max !== undefined ? ` max="${o.max}"` : '')}>`;
  return h`<div class="field${o.error ? ' has-error' : ''}"><label for="${id}">${o.label}${o.required ? h`<span class="req" aria-hidden="true"> *</span>` : ''}</label>${control}${o.hint ? h`<p class="hint" id="${id}-hint">${o.hint}</p>` : ''}${o.error ? h`<p class="field-error" id="${id}-err">${icon('alert', 'icon-sm')}${o.error}</p>` : ''}</div>`;
}

export function alertBox(
  tone: 'info' | 'success' | 'warning' | 'danger',
  title: string,
  body?: Safe | string,
  role: 'status' | 'alert' = tone === 'danger' ? 'alert' : 'status',
): Safe {
  return h`<div class="alert alert-${tone}" role="${role}">${icon(tone === 'success' ? 'check' : tone === 'info' ? 'info' : 'alert')}<div><p class="alert-title">${title}</p>${body ? h`<div class="alert-body">${body}</div>` : ''}</div></div>`;
}

export function errorSummary(fields: Record<string, string> | undefined, message?: string): Safe {
  if (!fields && !message) return h``;
  const entries = Object.entries(fields ?? {});
  return h`<div class="alert alert-danger error-summary" role="alert" tabindex="-1" data-autofocus>${icon('alert')}<div><p class="alert-title">${message ?? 'Some fields need attention.'}</p>${entries.length ? h`<ul>${entries.map(([k, v]) => h`<li><code>${k}</code>: ${v}</li>`)}</ul>` : ''}</div></div>`;
}

export function card(
  title: string | null,
  body: Safe | string,
  opts: {
    variant?: 'neutral' | 'inverse' | 'accent' | 'subtle';
    actions?: Safe;
    id?: string;
    headingLevel?: 2 | 3;
  } = {},
): Safe {
  const lvl = opts.headingLevel ?? 2;
  return h`<section class="card card-${opts.variant ?? 'neutral'}"${raw(opts.id ? ` id="${opts.id}"` : '')}>${title ? h`<div class="card-head">${raw(`<h${lvl} class="card-title">`)}${title}${raw(`</h${lvl}>`)}${opts.actions ?? ''}</div>` : ''}<div class="card-body">${body}</div></section>`;
}

export function metric(
  label: string,
  value: string,
  sub?: string,
  opts: { variant?: 'neutral' | 'inverse' | 'accent'; iconName?: string; href?: string } = {},
): Safe {
  const inner = h`<p class="metric-label">${opts.iconName ? icon(opts.iconName, 'metric-icon') : ''}${label}</p><p class="metric-value tabular">${value}</p>${sub ? h`<p class="metric-sub">${sub}</p>` : ''}`;
  return opts.href
    ? h`<a class="metric card-${opts.variant ?? 'neutral'}" href="${opts.href}">${inner}</a>`
    : h`<div class="metric card-${opts.variant ?? 'neutral'}">${inner}</div>`;
}

export function emptyState(title: string, body: string, action?: Safe): Safe {
  return h`<div class="empty">${icon('info')}<p class="empty-title">${title}</p><p>${body}</p>${action ?? ''}</div>`;
}

export function tabs(
  items: Array<{ key: string; label: string; href: string; count?: number }>,
  active: string,
  label: string,
): Safe {
  return h`<nav class="tabs" aria-label="${label}"><ul>${items.map(
    (t) =>
      h`<li><a href="${t.href}"${raw(t.key === active ? ' aria-current="page" class="active"' : '')}>${t.label}${t.count !== undefined ? h` <span class="count tabular">${t.count}</span>` : ''}</a></li>`,
  )}</ul></nav>`;
}

export function table(
  headers: Array<string | { label: string; sortKey?: string; numeric?: boolean }>,
  rows: Safe[],
  opts: {
    caption: string;
    empty?: Safe;
    sortHref?: (k: string) => string;
    sort?: string;
    order?: string;
  },
): Safe {
  if (rows.length === 0 && opts.empty) return opts.empty;
  return h`<div class="table-wrap" tabindex="0" role="region" aria-label="${opts.caption}"><table><caption class="sr-only">${opts.caption}</caption><thead><tr>${headers.map(
    (hd) => {
      const o = typeof hd === 'string' ? { label: hd } : hd;
      if (o.sortKey && opts.sortHref) {
        const active = opts.sort === o.sortKey;
        const aria = active ? (opts.order === 'asc' ? 'ascending' : 'descending') : 'none';
        return h`<th scope="col" aria-sort="${aria}"${raw(o.numeric ? ' class="num"' : '')}><a href="${opts.sortHref(o.sortKey)}">${o.label}${active ? (opts.order === 'asc' ? ' ↑' : ' ↓') : ''}</a></th>`;
      }
      return h`<th scope="col"${raw(o.numeric ? ' class="num"' : '')}>${o.label}</th>`;
    },
  )}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function breadcrumbs(items: Array<[string, string | null]>): Safe {
  return h`<nav class="breadcrumbs" aria-label="Breadcrumb"><ol>${items.map(([l, href], i) =>
    href && i < items.length - 1
      ? h`<li><a href="${href}">${l}</a></li>`
      : h`<li aria-current="page">${l}</li>`,
  )}</ol></nav>`;
}

export function pageHeader(
  title: string,
  opts: { subtitle?: string; actions?: Safe; crumbs?: Array<[string, string | null]> } = {},
): Safe {
  return h`<header class="page-header">${opts.crumbs ? breadcrumbs(opts.crumbs) : ''}<div class="page-header-row"><div><h1>${title}</h1>${opts.subtitle ? h`<p class="subtitle">${opts.subtitle}</p>` : ''}</div>${opts.actions ? h`<div class="page-actions">${opts.actions}</div>` : ''}</div></header>`;
}

/** Drawer rendered from URL state (?open=id); closing is a plain link. */
export function drawer(title: string, closeHref: string, body: Safe): Safe {
  return h`<div class="drawer-backdrop"><a class="drawer-scrim" href="${closeHref}" tabindex="-1" aria-hidden="true"></a><aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title" data-close-href="${closeHref}"><div class="drawer-head"><h2 id="drawer-title">${title}</h2><a class="btn btn-ghost" href="${closeHref}" data-drawer-close>${icon('x')}<span>Close</span></a></div><div class="drawer-body">${body}</div></aside></div>`;
}

export function gatedFeature(title: string, phase: string, missing: string[], body?: string): Safe {
  return card(
    null,
    h`<div class="gated">${icon('lock', 'gated-icon')}<div><p class="eyebrow">${phase} · not available yet</p><h2>${title}</h2>${body ? h`<p>${body}</p>` : ''}<p><strong>What is missing before this can be enabled:</strong></p><ul>${missing.map((m) => h`<li>${m}</li>`)}</ul><p class="muted">No data on this page is real or simulated. Controls are intentionally absent rather than non-functional.</p></div></div>`,
  );
}

export const inr = (paise: number | null | undefined): string =>
  paise === null || paise === undefined ? '—' : formatInr(paise);

export function time(isoStr: string | null | undefined, tz = 'Asia/Kolkata'): Safe {
  if (!isoStr) return h`<span>—</span>`;
  const d = new Date(isoStr);
  const label = new Intl.DateTimeFormat('en-IN', {
    timeZone: tz,
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
  return h`<time datetime="${isoStr}" title="${isoStr}">${label}</time>`;
}

export const dl = (rows: Array<[string, Safe | string | number | null | undefined]>): Safe =>
  h`<dl class="dl">${rows.map(([k, v]) => h`<div><dt>${k}</dt><dd>${v === null || v === undefined || v === '' ? '—' : v}</dd></div>`)}</dl>`;
