'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { formatTime } from '@/lib/format';
import { resetLayoutAction, saveLayoutAction, type LayoutItem } from '@/server/actions/preferences';
import type { Schemas } from '@/server/api';
import { Dialog } from '@/ui/Dialog';
import { Icon } from '@/ui/Icon';
import { useBackGuard } from '@/ui/dashboard/useBackGuard';
import { KIND_ICON, WidgetBody, type Widget } from '@/ui/dashboard/widgets';

type Size = LayoutItem['size'];
/** Where the person was going when the unsaved-changes guard stopped them. */
type Leave = { href: string } | { form: HTMLFormElement } | { back: true };
type Layout = Schemas['LayoutOut'];

const SIZES: Array<{ value: Size; label: string }> = [
  { value: 's', label: 'Small' },
  { value: 'm', label: 'Medium' },
  { value: 'l', label: 'Full width' },
];
const CATEGORIES = [
  'all',
  'workspace',
  'security',
  'developers',
  'agents',
  'calls',
  'campaigns',
  'results',
  'billing',
] as const;
const REFRESH_MS = 60_000;
const STALE_MS = 5 * 60_000;

function same(a: LayoutItem[], b: LayoutItem[]): boolean {
  return a.length === b.length && a.every((x, i) => x.id === b[i]?.id && x.size === b[i]?.size);
}

function move<T>(list: T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  if (item !== undefined) next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
  return next;
}

/**
 * Dashboard command center (requirements v1.1 U5). The saved layout lives on the server, versioned
 * per user and workspace. Editing works by pointer (drag), keyboard and touch (move buttons, size
 * menu), and unsaved edits are protected when leaving the page.
 */
export function Dashboard({
  widgets,
  layout: initialLayout,
  generatedAt,
  csrf,
  workspaceName,
}: {
  widgets: Widget[];
  layout: Layout;
  generatedAt: string;
  csrf: string;
  workspaceName: string;
}) {
  const router = useRouter();
  const byId = useMemo(() => new Map(widgets.map((w) => [w.id, w])), [widgets]);
  // The layout we saved in this tab wins until the server reports one at least as new.
  const [local, setSaved] = useState<Layout | null>(null);
  const saved = local && local.version >= initialLayout.version ? local : initialLayout;
  const [draft, setDraft] = useState<LayoutItem[] | null>(null);
  const [message, setMessage] = useState<{
    kind: 'ok' | 'error' | 'conflict';
    text: string;
  } | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // Where the person was going when the unsaved-changes guard stopped them.
  const [guard, setGuard] = useState<Leave | null>(null);
  const bypass = useRef(false);
  const root = useRef<HTMLElement>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropId, setDropId] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [refreshing, startRefresh] = useTransition();
  const [online, setOnline] = useState(true);
  const [now, setNow] = useState(() => Date.parse(generatedAt));
  const menuButton = useRef<HTMLButtonElement>(null);

  const editing = draft !== null;
  const items = draft ?? saved.items;
  const dirty = editing && !same(draft, saved.items);
  const visible = items.filter((i) => byId.has(i.id));

  // Bounded background refresh: once a minute, only while the tab is visible, online and not editing.
  useEffect(() => {
    if (editing) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible' && navigator.onLine)
        startRefresh(() => router.refresh());
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, [editing, router]);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    const tick = window.setInterval(() => setNow(Date.now()), 30_000);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  // Unsaved-changes guard: in-app links, forms outside the dashboard (workspace switcher, sign out)
  // and the browser Back button get a choice; closing or reloading the tab gets the browser's own
  // prompt (browsers do not allow custom dialogs on unload).
  const { leaveBack, replaceTarget } = useBackGuard(dirty, () => setGuard({ back: true }));
  useEffect(() => {
    if (!dirty) return;
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
        return;
      const a = (e.target as Element | null)?.closest('a[href]');
      if (!(a instanceof HTMLAnchorElement) || a.target === '_blank') return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname === window.location.pathname)
        return;
      e.preventDefault();
      e.stopPropagation();
      setGuard({ href: url.pathname + url.search });
    };
    const onSubmit = (e: SubmitEvent) => {
      const form = e.target;
      if (bypass.current || !(form instanceof HTMLFormElement) || root.current?.contains(form))
        return;
      e.preventDefault();
      e.stopPropagation();
      setGuard({ form });
    };
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    document.addEventListener('click', onClick, true);
    document.addEventListener('submit', onSubmit, true);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('submit', onSubmit, true);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [dirty]);

  const proceed = (target: Leave) => {
    if ('back' in target) {
      leaveBack();
    } else if ('href' in target) {
      // Replace the Back-guard entry instead of stacking a new page on top of it.
      if (replaceTarget()) router.replace(target.href);
      else router.push(target.href);
    } else {
      replaceTarget();
      bypass.current = true;
      target.form.requestSubmit();
      bypass.current = false;
    }
  };

  const startEditing = useCallback(() => {
    setDraft((d) => d ?? saved.items);
    setMessage(null);
  }, [saved.items]);

  const save = (then?: () => void) =>
    startTransition(async () => {
      if (!draft) return;
      const r = await saveLayoutAction(draft, saved.version, csrf);
      if (r.ok) {
        setSaved(r.layout);
        setDraft(null);
        setMessage({ kind: 'ok', text: 'Layout saved.' });
        then?.();
      } else if (r.conflict) {
        setMessage({
          kind: 'conflict',
          text: 'Your layout was changed in another window or device.',
        });
      } else {
        setMessage({
          kind: 'error',
          text: `The layout was not saved: ${r.message} Your changes are still here.`,
        });
      }
    });

  const reset = () =>
    startTransition(async () => {
      const r = await resetLayoutAction(csrf);
      if (r.ok) {
        setSaved(r.layout);
        setDraft(null);
        setMessage({ kind: 'ok', text: 'Layout reset to the default for your role.' });
      } else {
        setMessage({ kind: 'error', text: `The layout was not reset: ${r.message}` });
      }
    });

  const update = (fn: (list: LayoutItem[]) => LayoutItem[]) =>
    setDraft((d) => fn(d ?? saved.items));
  const onDrop = (target: string) => (e: DragEvent) => {
    e.preventDefault();
    if (dragId && dragId !== target) {
      update((list) =>
        move(
          list,
          list.findIndex((i) => i.id === dragId),
          list.findIndex((i) => i.id === target),
        ),
      );
    }
    setDragId(null);
    setDropId(null);
  };

  const stale = now - Date.parse(generatedAt) > STALE_MS;
  const freshness = (
    <p className="freshness" role="status">
      {online ? (stale ? 'Data may be out of date. ' : '') : 'You are offline. '}
      Updated{' '}
      <time dateTime={generatedAt} suppressHydrationWarning>
        {formatTime(generatedAt)}
      </time>{' '}
      IST
    </p>
  );

  return (
    <section ref={root} aria-labelledby="dash-h" className={editing ? 'stack editing' : 'stack'}>
      <div className="page-head">
        <div>
          <h1 id="dash-h">Overview</h1>
          <p className="workspace-name">{workspaceName}</p>
          {freshness}
        </div>
        <div className="dash-toolbar">
          {editing ? (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setCatalogOpen(true)}
              >
                <Icon name="plus" /> Add widgets
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={reset}
                aria-disabled={pending}
              >
                <Icon name="reset" /> Reset to default
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => setDraft(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn"
                onClick={() => save()}
                aria-disabled={pending || !dirty}
                disabled={pending || !dirty}
                data-pending={pending}
              >
                {pending ? 'Saving…' : 'Save layout'}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => startRefresh(() => router.refresh())}
                aria-disabled={refreshing}
              >
                {refreshing ? 'Refreshing…' : 'Refresh'}
              </button>
              <div className="menu-wrap">
                <button
                  ref={menuButton}
                  type="button"
                  className="btn btn-secondary"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-controls="widgets-menu"
                  onClick={() => setMenuOpen((o) => !o)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setMenuOpen(true);
                    }
                  }}
                >
                  <Icon name="widgets" /> Widgets
                </button>
                {menuOpen ? (
                  <WidgetsMenu
                    onClose={() => {
                      setMenuOpen(false);
                      menuButton.current?.focus();
                    }}
                    onAdd={() => {
                      setMenuOpen(false);
                      startEditing();
                      setCatalogOpen(true);
                    }}
                    onEdit={() => {
                      setMenuOpen(false);
                      startEditing();
                    }}
                  />
                ) : null}
              </div>
            </>
          )}
        </div>
      </div>

      {message ? (
        <p
          role={message.kind === 'ok' ? 'status' : 'alert'}
          className={`alert ${message.kind === 'ok' ? 'alert-ok' : 'alert-danger'}`}
        >
          {message.text}
          {message.kind === 'conflict' ? (
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => {
                setDraft(null);
                setMessage(null);
                router.refresh();
              }}
            >
              Load latest layout
            </button>
          ) : null}
        </p>
      ) : null}
      {editing ? (
        <p className="muted">
          Drag widgets to reorder them, or use the move buttons. Choose a size for each widget. Save
          when you are done.
        </p>
      ) : null}

      {visible.length === 0 ? (
        <div className="card state">
          <h2>Your dashboard is empty</h2>
          <p className="muted">Add widgets to see your workspace at a glance.</p>
          <button
            type="button"
            className="btn"
            onClick={() => {
              startEditing();
              setCatalogOpen(true);
            }}
          >
            <Icon name="plus" /> Add widgets
          </button>
        </div>
      ) : (
        <ul className="widget-grid" aria-label="Dashboard widgets">
          {visible.map((item, index) => {
            const w = byId.get(item.id) as Widget;
            const titleId = `w-${w.id}`;
            return (
              <li
                key={item.id}
                className={`card widget${w.id === 'workspace_readiness' ? ' widget-readiness' : ''}`}
                data-size={item.size}
                data-widget={w.id}
                data-dragging={dragId === item.id}
                data-drop={dropId === item.id && dragId !== item.id}
                draggable={editing}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', item.id);
                  setDragId(item.id);
                }}
                onDragOver={(e) => {
                  if (!editing) return;
                  e.preventDefault();
                  setDropId(item.id);
                }}
                onDragLeave={() => setDropId((d) => (d === item.id ? null : d))}
                onDrop={onDrop(item.id)}
                onDragEnd={() => {
                  setDragId(null);
                  setDropId(null);
                }}
                aria-labelledby={titleId}
              >
                <div className="widget-head">
                  <div>
                    <h2 id={titleId}>{w.title}</h2>
                    {w.time_range ? <p className="widget-meta">{w.time_range}</p> : null}
                  </div>
                  {editing ? <Icon name="dragHandle" /> : null}
                </div>
                <div className="widget-body">
                  <WidgetBody w={w} />
                </div>
                {!editing && w.drill_href ? (
                  <div className="widget-foot">
                    <span className="widget-meta" title={w.measurement}>
                      {w.measurement}
                    </span>
                    <Link href={w.drill_href}>
                      View<span className="visually-hidden"> {w.title}</span>
                    </Link>
                  </div>
                ) : null}
                {editing ? (
                  <div className="widget-edit">
                    <button
                      type="button"
                      className="btn btn-secondary btn-small icon-btn"
                      aria-label={`Move ${w.title} earlier`}
                      disabled={index === 0}
                      onClick={() => update((list) => move(list, index, index - 1))}
                    >
                      <Icon name="arrowUp" />
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-small icon-btn"
                      aria-label={`Move ${w.title} later`}
                      disabled={index === visible.length - 1}
                      onClick={() => update((list) => move(list, index, index + 1))}
                    >
                      <Icon name="arrowDown" />
                    </button>
                    <label className="visually-hidden" htmlFor={`size-${w.id}`}>
                      Size of {w.title}
                    </label>
                    <select
                      id={`size-${w.id}`}
                      value={item.size}
                      onChange={(e) =>
                        update((list) =>
                          list.map((i) =>
                            i.id === item.id ? { ...i, size: e.target.value as Size } : i,
                          ),
                        )
                      }
                    >
                      {SIZES.map((s) => (
                        <option key={s.value} value={s.value}>
                          {s.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      onClick={() => update((list) => list.filter((i) => i.id !== item.id))}
                    >
                      <Icon name="eyeOff" /> Hide<span className="visually-hidden"> {w.title}</span>
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <Catalog
        open={catalogOpen}
        onClose={() => setCatalogOpen(false)}
        widgets={widgets}
        selected={new Set(items.map((i) => i.id))}
        onAdd={(ids) => {
          update((list) => [
            ...list,
            ...ids
              .filter((id) => !list.some((i) => i.id === id))
              .map((id) => ({ id, size: byId.get(id)?.default_size ?? 's' })),
          ]);
          setCatalogOpen(false);
        }}
      />

      <Dialog
        open={guard !== null}
        onClose={() => setGuard(null)}
        title="Save your layout changes?"
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setGuard(null)}>
              Continue editing
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                const target = guard;
                setDraft(null);
                setGuard(null);
                if (target) proceed(target);
              }}
            >
              Discard and leave
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                const target = guard;
                setGuard(null);
                save(() => target && proceed(target));
              }}
            >
              Save and leave
            </button>
          </>
        }
      >
        <p>You changed the dashboard layout but did not save it.</p>
      </Dialog>
    </section>
  );
}

function WidgetsMenu({
  onClose,
  onAdd,
  onEdit,
}: {
  onClose: () => void;
  onAdd: () => void;
  onEdit: () => void;
}) {
  const ref = useRef<HTMLUListElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.parentElement?.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [onClose]);
  const onKeyDown = (e: KeyboardEvent) => {
    const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = (i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    } else if (e.key === 'Tab') {
      onClose();
    }
  };
  return (
    <ul
      ref={ref}
      id="widgets-menu"
      role="menu"
      aria-label="Widgets"
      className="menu"
      onKeyDown={onKeyDown}
    >
      <li role="none">
        <button type="button" role="menuitem" className="menu-item" onClick={onAdd}>
          <Icon name="plus" /> Add widgets
        </button>
      </li>
      <li role="none">
        <button type="button" role="menuitem" className="menu-item" onClick={onEdit}>
          <Icon name="widgets" /> Edit layout
        </button>
      </li>
    </ul>
  );
}

function Catalog({
  open,
  onClose,
  widgets,
  selected,
  onAdd,
}: {
  open: boolean;
  onClose: () => void;
  widgets: Widget[];
  selected: Set<string>;
  onAdd: (ids: string[]) => void;
}) {
  const [q, setQ] = useState('');
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]>('all');
  const [picked, setPicked] = useState<string[]>([]);
  const term = q.trim().toLowerCase();
  const shown = widgets.filter(
    (w) =>
      (category === 'all' || w.category === category) &&
      (!term || `${w.title} ${w.description} ${w.category}`.toLowerCase().includes(term)),
  );
  const close = () => {
    setPicked([]);
    onClose();
  };
  return (
    <Dialog
      open={open}
      onClose={close}
      title="Add widgets"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={close}>
            Cancel
          </button>
          <button
            type="button"
            className="btn"
            disabled={picked.length === 0}
            aria-disabled={picked.length === 0}
            onClick={() => {
              onAdd(picked);
              setPicked([]);
            }}
          >
            {picked.length
              ? `Add ${picked.length} widget${picked.length === 1 ? '' : 's'}`
              : 'Add widgets'}
          </button>
        </>
      }
    >
      <div className="search-box">
        <Icon name="search" />
        <label htmlFor="catalog-q" className="visually-hidden">
          Search widgets
        </label>
        <input
          id="catalog-q"
          type="search"
          placeholder="Search widgets…"
          autoComplete="off"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>
      <div className="catalog-filters" role="group" aria-label="Category">
        {CATEGORIES.map((c) => (
          <button
            key={c}
            type="button"
            className="chip"
            aria-pressed={category === c}
            onClick={() => setCategory(c)}
          >
            {c === 'all' ? 'All' : c[0]?.toUpperCase() + c.slice(1)}
          </button>
        ))}
      </div>
      <p className="visually-hidden" role="status">
        {shown.length} widgets shown
      </p>
      {shown.length === 0 ? <p className="muted">No widgets match “{q.trim()}”.</p> : null}
      <ul className="catalog">
        {shown.map((w) => {
          const onBoard = selected.has(w.id);
          const isPicked = picked.includes(w.id);
          const state = w.status === 'ok' ? (onBoard ? 'on' : 'ready') : w.status;
          return (
            <li key={w.id} className="catalog-item" data-selected={isPicked} data-state={w.status}>
              <div className="preview" aria-hidden="true">
                <Icon name={KIND_ICON[w.kind]} />
              </div>
              <h3>{w.title}</h3>
              <p className="muted">{w.description}</p>
              {state === 'on' ? (
                <span className="badge badge-ok">On your dashboard</span>
              ) : state === 'ready' ? (
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  aria-pressed={isPicked}
                  onClick={() =>
                    setPicked((p) => (isPicked ? p.filter((x) => x !== w.id) : [...p, w.id]))
                  }
                >
                  {isPicked ? 'Selected' : 'Select'}
                  <span className="visually-hidden"> {w.title}</span>
                </button>
              ) : state === 'forbidden' ? (
                <span className="badge badge-neutral">Not available for your role</span>
              ) : (
                <span className="badge badge-info">Arrives with {w.available_in}</span>
              )}
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}
