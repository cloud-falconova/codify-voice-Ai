'use client';

import { useCallback, useEffect, useRef } from 'react';

const MARK = '__codifyUnsavedGuard';
type HistoryState = Record<string, unknown> | null;

const currentState = (): HistoryState => window.history.state as HistoryState;
const isArmed = (): boolean => currentState()?.[MARK] === true;
const arm = (base: HistoryState) =>
  window.history.pushState({ ...(base ?? {}), [MARK]: true }, '', window.location.href);

/**
 * Browser Back protection for unsaved edits (requirements v1.1 U7.2).
 *
 * Browsers do not let a page cancel Back. While `dirty`, this keeps one extra history entry for the
 * same URL (a "sentinel") on top of the page's own entry. Back then lands on the page's own entry
 * instead of leaving: the hook re-adds the sentinel and calls `onBack` so the page can offer
 * Save and leave / Discard and leave / Continue editing. The sentinel copies the current history
 * state (including Next.js's own fields), so the App Router treats it as one of its entries.
 *
 * Browser limits (documented, not claimed): a long-press on Back that jumps several entries at once,
 * or a swipe gesture that the browser handles before page script, may bypass the prompt; closing or
 * reloading the tab is covered separately by `beforeunload`, which only shows the browser's own text.
 */
export function useBackGuard(dirty: boolean, onBack: () => void) {
  const onBackRef = useRef(onBack);
  const dirtyRef = useRef(dirty);
  const leaving = useRef(false);
  // A stable box, read in deferred cleanups: they must see the latest generation, not a snapshot.
  const generation = useRef({ n: 0 });

  useEffect(() => {
    onBackRef.current = onBack;
    dirtyRef.current = dirty;
  });

  useEffect(() => {
    if (!dirty) return;
    const gen = generation.current;
    const mine = ++gen.n;
    leaving.current = false;
    if (!isArmed()) arm(currentState());
    const onPop = (e: PopStateEvent) => {
      const state = e.state as HistoryState;
      if (leaving.current || state?.[MARK]) return;
      // Back left the sentinel and landed on this page's own entry: stay, re-arm, and ask.
      arm(state);
      onBackRef.current();
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      // Clean again (saved, cancelled or undone) and still on the sentinel: drop it, so one Back
      // press leaves as usual. Deferred, so an immediate re-arm (React re-running effects in
      // development) is not undone.
      window.setTimeout(() => {
        if (gen.n === mine && !dirtyRef.current && !leaving.current && isArmed()) {
          window.history.back();
        }
      }, 0);
    };
  }, [dirty]);

  /** Continue the Back the user asked for: skip the sentinel and this page's own entry. */
  const leaveBack = useCallback(() => {
    leaving.current = true;
    window.history.go(-2);
  }, []);

  /** Call before an in-app navigation away. Returns true when the current entry is the sentinel,
   * which the navigation should replace (so no extra Back step is left behind). */
  const replaceTarget = useCallback(() => {
    leaving.current = true;
    return isArmed();
  }, []);

  return { leaveBack, replaceTarget };
}
