'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import { formatDateTime, formatDay, formatInt, formatPercent, formatWeekday } from '@/lib/format';
import type { Schemas } from '@/server/api';
import { CountUp } from '@/ui/CountUp';
import { Icon, type IconName } from '@/ui/Icon';

export type Widget = Schemas['WidgetOut'];
type Data = Record<string, unknown>;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const arr = (v: unknown): Data[] =>
  Array.isArray(v) ? (v.filter((x) => x && typeof x === 'object') as Data[]) : [];
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export const KIND_ICON: Record<Widget['kind'], IconName> = {
  kpi: 'activity',
  ratio: 'chart',
  breakdown: 'members',
  series: 'chart',
  list: 'activity',
  checklist: 'check',
  alerts: 'alert',
};

/** Horizontal meter drawn with SVG geometry (no inline styles under the strict CSP). */
function Meter({ ratio, label }: { ratio: number; label: string }) {
  const pct = Math.max(0, Math.min(1, ratio));
  return (
    <svg
      className="meter-svg"
      viewBox="0 0 100 8"
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      <rect className="meter-track" x="0" y="0" width="100" height="8" rx="4" />
      <rect className="meter-fill" x="0" y="0" width={100 * pct} height="8" rx="4" />
    </svg>
  );
}

function Kpi({ w }: { w: Widget }) {
  const value = num(w.data?.value);
  return (
    <p className="kpi-value">
      {value === null ? '—' : <CountUp value={value} format={formatInt} />}
      {w.unit ? <span className="kpi-unit">{w.unit}</span> : null}
    </p>
  );
}

function Ratio({ w }: { w: Widget }) {
  const value = num(w.data?.value);
  const n = num(w.data?.numerator) ?? 0;
  const d = num(w.data?.denominator) ?? 0;
  const caption =
    d === 0
      ? `No ${w.denominator_label ?? 'data'} yet`
      : `${formatInt(n)} of ${formatInt(d)} ${w.denominator_label ?? ''}`;
  return (
    <>
      <p className="kpi-value">{formatPercent(value)}</p>
      {value === null ? null : (
        <Meter ratio={value / 100} label={`${formatPercent(value)}: ${caption}`} />
      )}
      <p className="widget-meta">{caption}</p>
    </>
  );
}

function Breakdown({ w }: { w: Widget }) {
  const items = arr(w.data?.items);
  const total = num(w.data?.denominator) ?? 0;
  return (
    <ul className="breakdown">
      {items.map((i) => {
        const v = num(i.value) ?? 0;
        const share = total ? (100 * v) / total : 0;
        const label = str(i.label);
        return (
          <li key={label}>
            <span className="capitalize">{label}</span>
            <Meter
              ratio={total ? v / total : 0}
              label={`${label}: ${formatInt(v)} of ${formatInt(total)}`}
            />
            <span className="num">
              {formatInt(v)} <span className="muted">({total ? formatPercent(share) : '—'})</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const CHART_W = 320;
const CHART_H = 150;
const PAD = { top: 34, right: 6, bottom: 24, left: 6 };

/** Bar chart with keyboard- and touch-reachable columns, an in-SVG tooltip that cannot be clipped
 * by scroll containers, a non-colour legend and a text table for assistive technology. */
function Series({ w }: { w: Widget }) {
  const series = arr(w.data?.series);
  const [focus, setFocus] = useState<number | null>(null);
  const tableId = useId();
  const max = Math.max(1, ...series.map((p) => num(p.total) ?? 0));
  const innerW = CHART_W - PAD.left - PAD.right;
  const innerH = CHART_H - PAD.top - PAD.bottom;
  const slot = innerW / Math.max(series.length, 1);
  const barW = Math.min(28, slot * 0.6);
  const total = series.reduce((a, p) => a + (num(p.total) ?? 0), 0);
  const errors = series.reduce((a, p) => a + (num(p.errors) ?? 0), 0);
  const tip = focus === null ? null : series[focus];
  return (
    <>
      <p className="widget-meta">
        {formatInt(total)} requests · {formatInt(errors)} errors · {w.time_range}
      </p>
      <svg
        className="chart"
        viewBox={`0 0 ${CHART_W} ${CHART_H}`}
        role="group"
        aria-label={`${w.title}, ${w.time_range}. Use Tab to read each day.`}
        aria-describedby={tableId}
        onMouseLeave={() => setFocus(null)}
      >
        <line
          className="axis"
          x1={PAD.left}
          x2={CHART_W - PAD.right}
          y1={CHART_H - PAD.bottom}
          y2={CHART_H - PAD.bottom}
        />
        {series.map((p, i) => {
          const t = num(p.total) ?? 0;
          const e = num(p.errors) ?? 0;
          const h = (t / max) * innerH;
          const eh = (e / max) * innerH;
          const x = PAD.left + i * slot + (slot - barW) / 2;
          const y = CHART_H - PAD.bottom - h;
          const day = formatDay(str(p.date));
          const label = `${day}: ${formatInt(t)} requests, ${formatInt(e)} errors`;
          return (
            <g
              key={str(p.date)}
              className="chart-col"
              tabIndex={0}
              role="img"
              aria-label={label}
              onFocus={() => setFocus(i)}
              onBlur={() => setFocus(null)}
              onMouseEnter={() => setFocus(i)}
              onClick={() => setFocus(i)}
            >
              <rect
                className="hit"
                x={PAD.left + i * slot}
                y={PAD.top - 4}
                width={slot}
                height={innerH + 4}
                rx="6"
                fill="transparent"
              />
              <rect
                className="bar"
                x={x}
                y={y}
                width={barW}
                height={Math.max(h, t ? 2 : 0)}
                rx="3"
              />
              {e ? (
                <circle
                  className="bar-err"
                  cx={x + barW / 2}
                  cy={CHART_H - PAD.bottom - eh}
                  r="3.5"
                />
              ) : null}
              <text x={x + barW / 2} y={CHART_H - 8} textAnchor="middle">
                {formatWeekday(str(p.date))}
              </text>
            </g>
          );
        })}
        {tip && focus !== null ? (
          <g className="svg-tip" aria-hidden="true">
            {(() => {
              const cx = PAD.left + focus * slot + slot / 2;
              const width = 150;
              const x = Math.min(Math.max(cx - width / 2, 0), CHART_W - width);
              return (
                <>
                  <rect x={x} y="0" width={width} height="28" rx="6" />
                  <text x={x + 8} y="18">
                    {formatDay(str(tip.date))}: {formatInt(num(tip.total) ?? 0)} ·{' '}
                    {formatInt(num(tip.errors) ?? 0)} err
                  </text>
                </>
              );
            })()}
          </g>
        ) : null}
      </svg>
      <ul className="legend">
        <li>
          <span className="swatch" aria-hidden="true" />
          Requests
        </li>
        <li>
          <span className="swatch swatch-err" aria-hidden="true" />
          Errors (4xx/5xx)
        </li>
      </ul>
      <table id={tableId} className="visually-hidden">
        <caption>
          {w.title} per day, {w.time_range}
        </caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Requests</th>
            <th scope="col">Errors</th>
          </tr>
        </thead>
        <tbody>
          {series.map((p) => (
            <tr key={str(p.date)}>
              <td>{formatDay(str(p.date))}</td>
              <td>{formatInt(num(p.total) ?? 0)}</td>
              <td>{formatInt(num(p.errors) ?? 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function Feed({ w }: { w: Widget }) {
  const items = arr(w.data?.items);
  if (!items.length) return <p className="muted">No privileged changes yet.</p>;
  return (
    <ul className="feed">
      {items.map((i) => (
        <li key={str(i.id)}>
          <span>
            {str(i.label)} <span className="muted">· {str(i.source)}</span>
          </span>
          <time dateTime={str(i.at)} suppressHydrationWarning>
            {formatDateTime(str(i.at))}
          </time>
        </li>
      ))}
    </ul>
  );
}

function Checklist({ w }: { w: Widget }) {
  const items = arr(w.data?.items);
  const n = num(w.data?.numerator) ?? 0;
  const d = num(w.data?.denominator) ?? 0;
  return (
    <>
      <p className="widget-meta">
        {formatInt(n)} of {formatInt(d)} done
      </p>
      <ul className="checklist">
        {items.map((i) => {
          const done = i.done === true;
          return (
            <li key={str(i.id)} data-done={done}>
              <span className="check-state" aria-hidden="true">
                {done ? <Icon name="check" /> : null}
              </span>
              <span>
                {done ? (
                  <>
                    {str(i.label)} <span className="visually-hidden">(done)</span>
                  </>
                ) : (
                  <Link href={str(i.href)}>
                    {str(i.label)} <span className="visually-hidden">(to do)</span>
                  </Link>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Alerts({ w }: { w: Widget }) {
  const items = arr(w.data?.items);
  if (!items.length) {
    return (
      <p className="row">
        <Icon name="check" className="icon-accent" /> Nothing needs attention.
      </p>
    );
  }
  return (
    <ul className="feed">
      {items.map((i) => (
        <li key={str(i.label)}>
          <span className="row">
            <Icon name="alert" className={str(i.severity) === 'warning' ? 'icon-accent' : ''} />
            <span>
              <span className="visually-hidden">
                {str(i.severity) === 'warning' ? 'Warning: ' : 'Note: '}
              </span>
              {str(i.label)}
            </span>
          </span>
          <Link href={str(i.href)}>Fix</Link>
        </li>
      ))}
    </ul>
  );
}

function AgentHealth({ w }: { w: Widget }) {
  const items = arr(w.data?.items);
  const total = num(w.data?.denominator) ?? 0;
  if (!items.length) {
    return (
      <p className="muted">
        No agents yet. <Link href="/app/agents/new">Create one</Link>
      </p>
    );
  }
  return (
    <>
      <p className="widget-meta">
        {formatInt(items.length)} of {formatInt(total)} agents shown, worst first
      </p>
      <ul className="feed">
        {items.map((i) => {
          const blockers = num(i.blockers) ?? 0;
          const warnings = num(i.warnings) ?? 0;
          return (
            <li key={str(i.id)}>
              <Link href={str(i.href)}>{str(i.label)}</Link>
              <span className={blockers ? 'badge badge-warn' : 'badge badge-ok'}>
                {blockers
                  ? `${formatInt(blockers)} blocker${blockers === 1 ? '' : 's'}`
                  : 'No blockers'}
                {warnings ? ` · ${formatInt(warnings)} warning${warnings === 1 ? '' : 's'}` : ''}
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

export function WidgetBody({ w }: { w: Widget }) {
  if (w.status === 'unavailable') {
    return (
      <p className="widget-unavailable">
        Arrives with {w.available_in}. No data is shown until then.
      </p>
    );
  }
  if (w.status === 'forbidden') {
    return <p className="widget-unavailable">Your role doesn&apos;t include this information.</p>;
  }
  if (w.id === 'agent_health') return <AgentHealth w={w} />;
  switch (w.kind) {
    case 'kpi':
      return <Kpi w={w} />;
    case 'ratio':
      return <Ratio w={w} />;
    case 'breakdown':
      return <Breakdown w={w} />;
    case 'series':
      return <Series w={w} />;
    case 'list':
      return <Feed w={w} />;
    case 'checklist':
      return <Checklist w={w} />;
    case 'alerts':
      return <Alerts w={w} />;
  }
}
