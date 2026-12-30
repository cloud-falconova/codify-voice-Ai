'use server';

import { revalidatePath } from 'next/cache';
import { call, type Schemas } from '@/server/api';
import { currentSession } from '@/server/auth';
import { csrfValid } from '@/server/session';

type Result = { ok: true; version: number } | { ok: false; conflict: boolean; message: string };

/** Persist the sidebar state. A conflict (changed in another tab) is retried once on top of the
 * latest version: for a two-state UI preference, the most recent explicit choice should win. */
export async function saveSidebarAction(
  sidebar: 'expanded' | 'collapsed',
  version: number,
  csrf: string,
): Promise<Result> {
  const s = await currentSession();
  if (!s || !csrfValid(s.sid, csrf))
    return { ok: false, conflict: false, message: 'Session expired.' };
  const put = (v: number) =>
    call<Schemas['PreferenceOut']>('PUT', '/v1/workspace/preferences/shell', {
      token: s.at,
      body: { value: { sidebar }, version: v },
    });
  let r = await put(version);
  if (!r.ok && r.status === 409) {
    const latest = await call<Schemas['PreferenceOut']>('GET', '/v1/workspace/preferences/shell', {
      token: s.at,
    });
    if (latest.ok) r = await put(latest.data.version);
  }
  return r.ok
    ? { ok: true, version: r.data.version }
    : { ok: false, conflict: r.status === 409, message: r.error.message };
}

export type LayoutItem = Schemas['LayoutItemOut'];
type LayoutResult =
  { ok: true; layout: Schemas['LayoutOut'] } | { ok: false; conflict: boolean; message: string };

export async function saveLayoutAction(
  items: LayoutItem[],
  version: number,
  csrf: string,
): Promise<LayoutResult> {
  const s = await currentSession();
  if (!s || !csrfValid(s.sid, csrf))
    return { ok: false, conflict: false, message: 'Session expired.' };
  const r = await call<Schemas['LayoutOut']>('PUT', '/v1/workspace/dashboard/layout', {
    token: s.at,
    body: { items: items.map((i) => ({ id: i.id, size: i.size })), version },
  });
  if (!r.ok) return { ok: false, conflict: r.status === 409, message: r.error.message };
  revalidatePath('/app');
  return { ok: true, layout: r.data };
}

export async function resetLayoutAction(csrf: string): Promise<LayoutResult> {
  const s = await currentSession();
  if (!s || !csrfValid(s.sid, csrf))
    return { ok: false, conflict: false, message: 'Session expired.' };
  const r = await call<Schemas['LayoutOut']>('DELETE', '/v1/workspace/dashboard/layout', {
    token: s.at,
  });
  if (!r.ok) return { ok: false, conflict: r.status === 409, message: r.error.message };
  revalidatePath('/app');
  return { ok: true, layout: r.data };
}
