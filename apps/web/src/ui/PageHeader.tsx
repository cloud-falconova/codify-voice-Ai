import Link from 'next/link';
import type { ReactNode } from 'react';

export interface Crumb {
  href?: string;
  label: string;
}

/** Page heading with breadcrumbs and an actions slot (requirements v1.1 U3.1). */
export function PageHeader({
  title,
  description,
  crumbs = [],
  actions,
}: {
  title: string;
  description?: ReactNode;
  crumbs?: Crumb[];
  actions?: ReactNode;
}) {
  return (
    <div className="page-head">
      <div>
        {crumbs.length ? (
          <nav aria-label="Breadcrumb" className="crumbs">
            <ol>
              {crumbs.map((c, i) => (
                <li key={`${c.label}-${i}`}>
                  {c.href ? (
                    <Link href={c.href}>{c.label}</Link>
                  ) : (
                    <span aria-current="page">{c.label}</span>
                  )}
                </li>
              ))}
            </ol>
          </nav>
        ) : null}
        <h1>{title}</h1>
        {description ? <p className="muted">{description}</p> : null}
      </div>
      {actions ? <div className="dash-toolbar">{actions}</div> : null}
    </div>
  );
}
