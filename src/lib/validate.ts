import { badRequest, type FieldErrors } from './errors.ts';

/**
 * Minimal typed schema validator (no third-party dependency available offline).
 * Each validator returns the parsed value or records a field error.
 */
export type Validator<T> = (value: unknown, path: string, errors: FieldErrors) => T | undefined;

interface StrOpts {
  min?: number;
  max?: number;
  pattern?: RegExp;
  optional?: boolean;
  trim?: boolean;
}

export const str =
  (opts: StrOpts = {}): Validator<string> =>
  (value, path, errors) => {
    if (value === undefined || value === null || value === '') {
      if (opts.optional) return undefined;
      errors[path] = 'Required.';
      return undefined;
    }
    if (typeof value !== 'string') {
      errors[path] = 'Must be text.';
      return undefined;
    }
    const v = opts.trim === false ? value : value.trim();
    if (opts.min !== undefined && v.length < opts.min) {
      errors[path] = `Must be at least ${opts.min} characters.`;
      return undefined;
    }
    if (opts.max !== undefined && v.length > opts.max) {
      errors[path] = `Must be at most ${opts.max} characters.`;
      return undefined;
    }
    if (opts.pattern && !opts.pattern.test(v)) {
      errors[path] = 'Invalid format.';
      return undefined;
    }
    return v;
  };

export const int =
  (opts: { min?: number; max?: number; optional?: boolean } = {}): Validator<number> =>
  (value, path, errors) => {
    if (value === undefined || value === null || value === '') {
      if (opts.optional) return undefined;
      errors[path] = 'Required.';
      return undefined;
    }
    const n = typeof value === 'string' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isInteger(n)) {
      errors[path] = 'Must be a whole number.';
      return undefined;
    }
    if (opts.min !== undefined && n < opts.min) {
      errors[path] = `Must be ≥ ${opts.min}.`;
      return undefined;
    }
    if (opts.max !== undefined && n > opts.max) {
      errors[path] = `Must be ≤ ${opts.max}.`;
      return undefined;
    }
    return n;
  };

export const bool =
  (opts: { optional?: boolean } = {}): Validator<boolean> =>
  (value, path, errors) => {
    if (value === undefined || value === null || value === '') {
      if (opts.optional) return undefined;
      return false;
    }
    if (typeof value === 'boolean') return value;
    if (value === 'on' || value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    errors[path] = 'Must be true or false.';
    return undefined;
  };

export const oneOf =
  <T extends string>(values: readonly T[], opts: { optional?: boolean } = {}): Validator<T> =>
  (value, path, errors) => {
    if (value === undefined || value === null || value === '') {
      if (opts.optional) return undefined;
      errors[path] = 'Required.';
      return undefined;
    }
    if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
      errors[path] = `Must be one of: ${values.join(', ')}.`;
      return undefined;
    }
    return value as T;
  };

export const arrayOf =
  <T>(item: Validator<T>, opts: { max?: number; optional?: boolean } = {}): Validator<T[]> =>
  (value, path, errors) => {
    if (value === undefined || value === null) {
      if (opts.optional) return undefined;
      return [];
    }
    if (!Array.isArray(value)) {
      errors[path] = 'Must be a list.';
      return undefined;
    }
    if (opts.max !== undefined && value.length > opts.max) {
      errors[path] = `At most ${opts.max} items.`;
      return undefined;
    }
    const out: T[] = [];
    value.forEach((v, i) => {
      const r = item(v, `${path}[${i}]`, errors);
      if (r !== undefined) out.push(r);
    });
    return out;
  };

type Shape = Record<string, Validator<unknown>>;
type Infer<S extends Shape> = { [K in keyof S]: S[K] extends Validator<infer T> ? T : never };

export const obj =
  <S extends Shape>(shape: S, opts: { optional?: boolean } = {}): Validator<Infer<S>> =>
  (value, path, errors) => {
    if (value === undefined || value === null) {
      if (opts.optional) return undefined;
      value = {};
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
      errors[path || '_'] = 'Must be an object.';
      return undefined;
    }
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(shape)) {
      const r = v(src[key], path ? `${path}.${key}` : key, errors);
      if (r !== undefined) out[key] = r;
    }
    return out as Infer<S>;
  };

/** Parse input or throw a 400 with typed field errors. */
export function parse<T>(validator: Validator<T>, value: unknown): T {
  const errors: FieldErrors = {};
  const result = validator(value, '', errors);
  if (Object.keys(errors).length > 0 || result === undefined) {
    throw badRequest('Some fields need attention.', errors);
  }
  return result;
}
