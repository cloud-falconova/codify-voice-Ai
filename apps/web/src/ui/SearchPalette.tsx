'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { NAV } from '@/lib/nav';
import { Dialog } from '@/ui/Dialog';
import { Icon, type IconName } from '@/ui/Icon';

interface Result {
  type: 'page' | 'member' | 'invitation' | 'api_key';
  id: string;
  title: string;
  subtitle: string;
  href: string;
}

type Status = 'idle' | 'loading' | 'ready' | 'error';

const GROUP: Record<Result['type'], { label: string; icon: IconName }> = {
  page: { label: 'Pages', icon: 'overview' },
  member: { label: 'Members', icon: 'user' },
  invitation: { label: 'Invitations', icon: 'members' },
  api_key: { label: 'API keys', icon: 'key' },
};

/**
 * Command palette (requirements v1.1 U2.3). Pages match locally; records come from the API through
 * the BFF. Requests are debounced, cancelled when superseded and time-bounded, and stale responses
 * are ignored, so results always match what is typed.
 */
export function SearchPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const [q, setQ] = useState('');
  // The response is stored with the query it answers; a response for any other query is ignored.
  const [res, setRes] = useState<{ term: string; status: Status; records: Result[] }>({
    term: '',
    status: 'idle',
    records: [],
  });
  const [active, setActive] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const term = q.trim().toLowerCase();
  const pages: Result[] = useMemo(
    () =>
      term
        ? NAV.filter((n) => `${n.label} ${n.keywords}`.toLowerCase().includes(term)).map((n) => ({
            type: 'page',
            id: n.href,
            title: n.label,
            subtitle: n.href,
            href: n.href,
          }))
        : [],
    [term],
  );

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [open]);

  useEffect(() => {
    if (term.length < 2) return;
    const controller = new AbortController();
    let timedOut = false;
    const timeout = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 8000);
    const debounce = window.setTimeout(async () => {
      setRes({ term, status: 'loading', records: [] });
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(term)}`, {
          signal: controller.signal,
          headers: { accept: 'application/json' },
        });
        if (res.status === 401) {
          router.replace('/login?notice=expired');
          return;
        }
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as { results: Result[] };
        setRes({ term, status: 'ready', records: body.results });
        setActive(0);
      } catch {
        // Superseded by newer input: ignore. Timed out or failed: show a retry.
        if (controller.signal.aborted && !timedOut) return;
        setRes({ term, status: 'error', records: [] });
      }
    }, 200);
    return () => {
      window.clearTimeout(debounce);
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [term, attempt, router]);

  const searching = term.length >= 2;
  const current: typeof res =
    res.term === term ? res : { term, status: searching ? 'loading' : 'idle', records: [] };
  const status = current.status;
  const results = searching ? [...pages, ...current.records] : pages;
  // Keyboard selection activates the real link, so navigation behaves exactly like a click
  // (including the dashboard's unsaved-changes guard).
  const go = (index: number) => {
    const link = document.getElementById(`${listId}-${index}`);
    onClose(); // close first: a guard that stops the click must not leave the palette open
    link?.click();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, Math.max(results.length - 1, 0)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (results[active]) go(active);
    }
  };

  const reset = () => {
    setQ('');
    inputRef.current?.focus();
  };

  const statusText =
    status === 'loading'
      ? 'Searching…'
      : searching && status === 'ready'
        ? `${results.length} result${results.length === 1 ? '' : 's'}`
        : '';

  return (
    <Dialog open={open} onClose={onClose} title="Search">
      <div className="search-box">
        <Icon name="search" />
        <label htmlFor={`${listId}-q`} className="visually-hidden">
          Search
        </label>
        <input
          ref={inputRef}
          id={`${listId}-q`}
          type="search"
          role="combobox"
          aria-expanded={results.length > 0}
          aria-controls={listId}
          aria-activedescendant={results[active] ? `${listId}-${active}` : undefined}
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck={false}
          placeholder="Search members, keys and pages…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKeyDown}
          maxLength={80}
        />
        {q ? (
          <button type="button" className="btn btn-ghost btn-small" onClick={reset}>
            Clear
          </button>
        ) : null}
      </div>
      <p className="visually-hidden" role="status" aria-live="polite">
        {statusText}
      </p>
      {term.length < 2 ? (
        <p className="muted">
          Type at least 2 characters. Press Enter to open the highlighted result.
        </p>
      ) : null}
      {searching && status === 'error' ? (
        <p className="alert alert-danger" role="alert">
          Search is unavailable right now.
          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => setAttempt((n) => n + 1)}
          >
            Try again
          </button>
        </p>
      ) : null}
      {searching && status === 'ready' && results.length === 0 ? (
        <p className="muted">
          No matches for “{q.trim()}”. Try a name, an email or an API key name.
        </p>
      ) : null}
      <ul className="results" id={listId} role="listbox" aria-label="Search results">
        {results.map((r, i) => {
          const header = i === 0 || results[i - 1]?.type !== r.type ? GROUP[r.type].label : null;
          return (
            <li key={`${r.type}-${r.id}`} role="presentation">
              {header ? (
                <p className="results-group" aria-hidden="true">
                  {header}
                </p>
              ) : null}
              <Link
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className="result"
                href={r.href}
                onClick={onClose}
                onMouseEnter={() => setActive(i)}
              >
                <Icon name={GROUP[r.type].icon} />
                <span>
                  {r.title}
                  <small>
                    {GROUP[r.type].label.replace(/s$/, '')} · {r.subtitle}
                  </small>
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}
