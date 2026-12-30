import { COPYRIGHT, CREDIT } from '@/lib/brand';

/** Shared footer for the public site, the admin console and the customer Agent Panel. */
export function Footer() {
  return (
    <footer className="site-footer">
      <p>{COPYRIGHT}</p>
      <p>{CREDIT}</p>
    </footer>
  );
}
