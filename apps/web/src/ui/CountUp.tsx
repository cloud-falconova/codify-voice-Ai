'use client';

import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';

const noopSubscribe = () => () => {};

/**
 * Animates a verified integer to its final value (requirements v1.1 U4.2): from 0 when the widget
 * first appears after a client navigation, and from the previous value on every update. On a full
 * page load the server-rendered final value is shown as is (animating it would flash the real number,
 * then 0). The accessible text is always the final value; reduced motion skips animation entirely.
 * Never used for money.
 */
export function CountUp({ value, format }: { value: number; format: (n: number) => string }) {
  // false while hydrating server HTML, true when mounted by a client render.
  const clientMounted = useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false,
  );
  // Client-mounted widgets start at 0; hydrated ones show the server-rendered final value.
  const [shown, setShown] = useState(() => (clientMounted ? 0 : value));
  // What is currently on screen. Animations start from here, so an interrupted or replayed effect
  // (React Strict Mode runs effects twice in development) resumes instead of sticking.
  const onScreen = useRef<number>(clientMounted ? 0 : value);

  useLayoutEffect(() => {
    const start = onScreen.current;
    if (start === value) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let frame = 0;
    const show = (n: number) => {
      onScreen.current = n;
      setShown(n);
    };
    if (reduce) {
      frame = requestAnimationFrame(() => show(value));
      return () => cancelAnimationFrame(frame);
    }
    const began = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - began) / 600);
      const eased = 1 - Math.pow(1 - t, 3);
      show(Math.round(start + (value - start) * eased));
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value]);

  return (
    <>
      <span aria-hidden="true">{format(shown)}</span>
      <span className="visually-hidden">{format(value)}</span>
    </>
  );
}
