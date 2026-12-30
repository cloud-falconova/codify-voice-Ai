/** Parse urlencoded bodies with bracket notation: a[0][b]=1 → { a: [{ b: '1' }] }. */
export function parseNested(params: URLSearchParams): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [rawKey, value] of params) {
    const parts = rawKey.replace(/\]/g, '').split('[');
    if (parts.some((p) => p === '__proto__' || p === 'constructor' || p === 'prototype')) continue;
    let node: Record<string, unknown> | unknown[] = root;
    for (let i = 0; i < parts.length; i++) {
      const key = parts[i];
      const last = i === parts.length - 1;
      const nextIsIndex = !last && /^\d+$/.test(parts[i + 1]);
      const k: string | number = Array.isArray(node) ? Number(key) : key;
      if (Array.isArray(node) && (!Number.isInteger(k) || (k as number) > 500)) break;
      const container = node as Record<string | number, unknown>;
      if (last) {
        const existing = container[k];
        if (existing === undefined) container[k] = value;
        else if (Array.isArray(existing)) existing.push(value);
        else container[k] = [existing, value];
      } else {
        if (container[k] === undefined || typeof container[k] !== 'object')
          container[k] = nextIsIndex ? [] : {};
        node = container[k] as Record<string, unknown> | unknown[];
      }
    }
  }
  return compactArrays(root) as Record<string, unknown>;
}

function compactArrays(v: unknown): unknown {
  if (Array.isArray(v)) return v.filter((x) => x !== undefined).map(compactArrays);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = compactArrays(x);
    return out;
  }
  return v;
}
