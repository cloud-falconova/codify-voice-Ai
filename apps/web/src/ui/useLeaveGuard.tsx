'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useBackGuard } from '@/ui/dashboard/useBackGuard';
import { Dialog } from '@/ui/Dialog';

/** Where the person was going when the guard stopped them. */
export type Leave = { back: true } | { href: string } | { form: HTMLFormElement };

/**
 * Unsaved-changes guard for editors (requirements v1.1 U7.2): in-app links, forms outside the
 * editor (workspace switcher, sign out) and the browser Back button get a choice; closing or
 * reloading the tab gets the browser's own prompt. Browser limits are the same as useBackGuard's.
 */
export function useLeaveGuard(dirty: boolean, root: RefObject<HTMLElement | null>) {
  const router = useRouter();
  const [pending, setPending] = useState<Leave | null>(null);
  const bypass = useRef(false);
  const { leaveBack, replaceTarget } = useBackGuard(dirty, () => setPending({ back: true }));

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
      setPending({ href: url.pathname + url.search });
    };
    const onSubmit = (e: SubmitEvent) => {
      const form = e.target;
      if (bypass.current || !(form instanceof HTMLFormElement) || root.current?.contains(form))
        return;
      e.preventDefault();
      e.stopPropagation();
      setPending({ form });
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
  }, [dirty, root]);

  const proceed = (target: Leave) => {
    if ('back' in target) {
      leaveBack();
    } else if ('href' in target) {
      if (replaceTarget()) router.replace(target.href);
      else router.push(target.href);
    } else {
      replaceTarget();
      bypass.current = true;
      target.form.requestSubmit();
      bypass.current = false;
    }
  };

  return { pending, cancel: () => setPending(null), proceed };
}

export function LeaveDialog({
  pending,
  onCancel,
  onDiscard,
  onSave,
  saving,
}: {
  pending: Leave | null;
  onCancel: () => void;
  onDiscard: () => void;
  onSave: () => void;
  saving: boolean;
}) {
  return (
    <Dialog
      open={pending !== null}
      onClose={onCancel}
      title="Save your changes?"
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            Continue editing
          </button>
          <button type="button" className="btn btn-secondary" onClick={onDiscard}>
            Discard and leave
          </button>
          <button
            type="button"
            className="btn"
            onClick={onSave}
            disabled={saving}
            aria-disabled={saving}
          >
            {saving ? 'Saving…' : 'Save and leave'}
          </button>
        </>
      }
    >
      <p>Some edits to this draft are not saved yet.</p>
    </Dialog>
  );
}
