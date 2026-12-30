/** Shell stays in place; only the content area shows a skeleton sized like the dashboard grid. */
export default function Loading() {
  return (
    <div aria-busy="true" aria-live="polite" className="stack">
      <span className="visually-hidden">Loading…</span>
      <div className="skeleton sk-line" />
      <div className="skeleton sk-title" />
      <ul className="widget-grid" aria-hidden="true">
        {['l', 's', 's', 's', 's', 'm', 'm'].map((size, i) => (
          <li key={i} className="widget skeleton sk-card" data-size={size} />
        ))}
      </ul>
    </div>
  );
}
