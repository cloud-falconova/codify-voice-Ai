'use client';

import { createContext, useContext, useState, type ReactNode } from 'react';
import { fieldId, issuesFor, type Issue } from '@/lib/agents';

/** Errors from a rejected save, keyed by draft path ("locales[0].greeting"). */
export const FieldErrors = createContext<Record<string, string>>({});

export type Path = readonly (string | number)[];
export type Edit = (path: Path, value: unknown) => void;

/** "locales[1].greeting" for a path such as ['locales', 1, 'greeting']. */
export function pathKey(path: Path): string {
  return path.reduce<string>(
    (acc, part) =>
      typeof part === 'number' ? `${acc}[${part}]` : acc ? `${acc}.${part}` : String(part),
    '',
  );
}

function Problems({ id, problems }: { id: string; problems: Issue[] }) {
  if (problems.length === 0) return null;
  return (
    <ul id={id} className="field-problems">
      {problems.map((p) => (
        <li
          key={`${p.code}-${p.field}`}
          className={p.severity === 'blocker' ? 'field-error' : 'hint'}
        >
          {p.severity === 'blocker' ? 'Blocker: ' : 'Warning: '}
          {p.message}
        </li>
      ))}
    </ul>
  );
}

interface Common {
  path: Path;
  label: string;
  issues: readonly Issue[];
  hint?: string | undefined;
  disabled?: boolean | undefined;
  /** Extra error text for this field (for example, from a rejected save). */
  error?: string | undefined;
}

function useDescribed({ path, issues, hint, error: own }: Common) {
  const key = pathKey(path);
  const id = fieldId(key);
  const saved = useContext(FieldErrors);
  const error = own ?? saved[key];
  const problems = issues.filter((i) => i.field === key);
  const invalid = Boolean(error) || problems.some((p) => p.severity === 'blocker');
  const describedBy =
    [hint ? `${id}-hint` : '', problems.length ? `${id}-problems` : '', error ? `${id}-err` : '']
      .filter(Boolean)
      .join(' ') || undefined;
  return { id, problems, invalid, describedBy, error };
}

function Frame({
  id,
  label,
  hint,
  error,
  problems,
  children,
}: {
  id: string;
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
  problems: Issue[];
  children: ReactNode;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {hint ? (
        <p id={`${id}-hint`} className="hint">
          {hint}
        </p>
      ) : null}
      {children}
      <Problems id={`${id}-problems`} problems={problems} />
      {error ? (
        <p id={`${id}-err`} className="field-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function TextInput(
  props: Common & {
    value: string;
    onChange: (value: string) => void;
    maxLength: number;
    inputMode?: 'text' | 'numeric';
  },
) {
  const { id, problems, invalid, describedBy, error } = useDescribed(props);
  return (
    <Frame id={id} label={props.label} hint={props.hint} error={error} problems={problems}>
      <input
        id={id}
        value={props.value}
        maxLength={props.maxLength}
        inputMode={props.inputMode}
        disabled={props.disabled}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onChange={(e) => props.onChange(e.target.value)}
        autoComplete="off"
      />
    </Frame>
  );
}

export function NumberInput(
  props: Common & { value: number; onChange: (value: number) => void; min: number; max: number },
) {
  const { id, problems, invalid, describedBy, error } = useDescribed(props);
  // While focused, keep what the person typed; commit only whole numbers inside the range.
  const [text, setText] = useState<string | null>(null);
  const shown = text ?? String(props.value);
  const n = Number(shown);
  const valid = shown.trim() !== '' && Number.isInteger(n) && n >= props.min && n <= props.max;
  const rangeError = valid ? undefined : `Use a whole number from ${props.min} to ${props.max}.`;
  return (
    <Frame
      id={id}
      label={props.label}
      hint={props.hint}
      error={error ?? rangeError}
      problems={problems}
    >
      <input
        id={id}
        type="number"
        inputMode="numeric"
        value={shown}
        min={props.min}
        max={props.max}
        step={1}
        disabled={props.disabled}
        aria-invalid={invalid || !valid || undefined}
        aria-describedby={
          [...new Set([...(describedBy ?? '').split(' '), valid ? '' : `${id}-err`])]
            .filter(Boolean)
            .join(' ') || undefined
        }
        onFocus={() => setText(String(props.value))}
        onBlur={() => setText(null)}
        onChange={(e) => {
          setText(e.target.value);
          const next = Number(e.target.value);
          if (
            e.target.value.trim() !== '' &&
            Number.isInteger(next) &&
            next >= props.min &&
            next <= props.max
          ) {
            props.onChange(next);
          }
        }}
      />
    </Frame>
  );
}

export function TextArea(
  props: Common & {
    value: string;
    onChange: (value: string) => void;
    maxLength: number;
    rows?: number;
    lang?: string | undefined;
  },
) {
  const { id, problems, invalid, describedBy, error } = useDescribed(props);
  return (
    <Frame id={id} label={props.label} hint={props.hint} error={error} problems={problems}>
      <textarea
        id={id}
        value={props.value}
        maxLength={props.maxLength}
        rows={props.rows ?? 3}
        lang={props.lang}
        disabled={props.disabled}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onChange={(e) => props.onChange(e.target.value)}
      />
    </Frame>
  );
}

export function SelectInput<T extends string>(
  props: Common & {
    value: T;
    onChange: (value: T) => void;
    options: readonly { value: T; label: string }[];
  },
) {
  const { id, problems, invalid, describedBy, error } = useDescribed(props);
  return (
    <Frame id={id} label={props.label} hint={props.hint} error={error} problems={problems}>
      <select
        id={id}
        value={props.value}
        disabled={props.disabled}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        onChange={(e) => props.onChange(e.target.value as T)}
      >
        {props.options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </Frame>
  );
}

export function CheckInput(
  props: Common & { checked: boolean; onChange: (checked: boolean) => void },
) {
  const { id, problems, invalid, describedBy } = useDescribed(props);
  return (
    <div className="field">
      <div className="field-check">
        <input
          id={id}
          type="checkbox"
          checked={props.checked}
          disabled={props.disabled}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onChange={(e) => props.onChange(e.target.checked)}
        />
        <label htmlFor={id}>{props.label}</label>
      </div>
      {props.hint ? (
        <p id={`${id}-hint`} className="hint">
          {props.hint}
        </p>
      ) : null}
      <Problems id={`${id}-problems`} problems={problems} />
    </div>
  );
}

/** Issues about a whole row or list (for example "tools[1]" or "facts"), shown above it. */
export function RowProblems({ issues, path }: { issues: readonly Issue[]; path: string }) {
  const own = issuesFor(issues, path).filter((i) => i.field === path);
  if (own.length === 0) return null;
  return (
    <ul className="field-problems" id={fieldId(path)} tabIndex={-1}>
      {own.map((p) => (
        <li key={p.code + p.message} className={p.severity === 'blocker' ? 'field-error' : 'hint'}>
          {p.severity === 'blocker' ? 'Blocker: ' : 'Warning: '}
          {p.message}
        </li>
      ))}
    </ul>
  );
}
