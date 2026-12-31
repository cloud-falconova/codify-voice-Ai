'use client';

import { createContext, useActionState, useContext, useId, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import { initialState, type FormState } from '@/lib/forms';

type Action = (state: FormState, form: FormData) => Promise<FormState>;

const StateContext = createContext<FormState>(initialState);

/** The enclosing ActionForm's latest result (errors and preserved values), for custom fields. */
export function useActionFormState(): FormState {
  return useContext(StateContext);
}

/**
 * A form bound to a server action. Works without JavaScript (progressive enhancement); with it,
 * errors and preserved values render in place. Children read the action's result from context,
 * so server components can compose fields directly.
 */
export function ActionForm({
  action,
  children,
  csrf,
  submit,
  className,
  danger,
  hidden,
  label,
  srSubmit,
}: {
  action: Action;
  children?: ReactNode;
  csrf?: string;
  submit: string;
  className?: string;
  danger?: boolean;
  hidden?: Record<string, string>;
  label?: string;
  /** Extra words for screen readers on the submit button (for example, which item it acts on). */
  srSubmit?: string;
}) {
  const [state, formAction] = useActionState(action, initialState);
  const alertId = useId();
  return (
    <StateContext.Provider value={state}>
      <form
        action={formAction}
        className={className ?? 'stack'}
        noValidate
        aria-label={label}
        aria-describedby={state.error ? alertId : undefined}
      >
        {csrf ? <input type="hidden" name="csrf" value={csrf} /> : null}
        {Object.entries(hidden ?? {}).map(([k, v]) => (
          <input key={k} type="hidden" name={k} value={v} />
        ))}
        {state.error ? (
          <p id={alertId} role="alert" className="alert alert-danger">
            {state.error}
          </p>
        ) : null}
        {state.notice ? (
          <p role="status" className="alert alert-ok">
            {state.notice}
          </p>
        ) : null}
        {children}
        <Submit label={submit} danger={danger ?? false} srLabel={srSubmit} />
      </form>
    </StateContext.Provider>
  );
}

function Submit({
  label,
  danger,
  srLabel,
}: {
  label: string;
  danger: boolean;
  srLabel?: string | undefined;
}) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      className={danger ? 'btn btn-danger' : 'btn'}
      disabled={pending}
      aria-disabled={pending}
      data-pending={pending}
    >
      {pending ? 'Working…' : label}
      {srLabel ? <span className="visually-hidden"> {srLabel}</span> : null}
    </button>
  );
}

export function Field({
  name,
  label,
  type = 'text',
  autoComplete,
  hint,
  required = true,
  inputMode,
  defaultValue,
  maxLength,
}: {
  name: string;
  label: string;
  type?: string;
  autoComplete?: string;
  hint?: string;
  required?: boolean;
  inputMode?: 'numeric' | 'email' | 'text';
  defaultValue?: string;
  maxLength?: number;
}) {
  const state = useContext(StateContext);
  const id = useId();
  const error = state.fields?.[name];
  const describedBy = [hint ? `${id}-hint` : '', error ? `${id}-err` : '']
    .filter(Boolean)
    .join(' ');
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {hint ? (
        <p id={`${id}-hint`} className="hint">
          {hint}
        </p>
      ) : null}
      <input
        id={id}
        name={name}
        type={type}
        autoComplete={autoComplete}
        required={required}
        inputMode={inputMode}
        maxLength={maxLength}
        defaultValue={state.values?.[name] ?? defaultValue}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
      />
      {error ? (
        <p id={`${id}-err`} className="field-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function Select({
  name,
  label,
  options,
  defaultValue,
}: {
  name: string;
  label: string;
  options: Array<{ value: string; label: string }>;
  defaultValue?: string;
}) {
  const state = useContext(StateContext);
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} name={name} defaultValue={state.values?.[name] ?? defaultValue}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function Checkbox({ name, label }: { name: string; label: string }) {
  const state = useContext(StateContext);
  const id = useId();
  const error = state.fields?.[name];
  return (
    <div className="field field-check">
      <input
        id={id}
        name={name}
        type="checkbox"
        value="yes"
        defaultChecked={state.values?.[name] === 'yes'}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-err` : undefined}
      />
      <label htmlFor={id}>{label}</label>
      {error ? (
        <p id={`${id}-err`} className="field-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Shows a one-time value returned by the action (API key token, recovery codes, secrets). */
export function Reveal({ name, label, note }: { name: string; label: string; note: string }) {
  const state = useContext(StateContext);
  const value = state.reveal?.[name];
  if (value === undefined) return null;
  return (
    <div className="reveal" role="status">
      <p className="reveal-label">{label}</p>
      {Array.isArray(value) ? (
        <ul className="codes">
          {value.map((v) => (
            <li key={v}>
              <code>{v}</code>
            </li>
          ))}
        </ul>
      ) : (
        <code className="secret" data-testid={`reveal-${name}`}>
          {value}
        </code>
      )}
      <p className="hint">{note}</p>
    </div>
  );
}
