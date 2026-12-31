'use client';

import { PURPOSE_LABEL } from '@/lib/agents';
import type { Schemas } from '@/server/api';
import { useActionFormState } from '@/ui/forms';

type Purpose = Schemas['AgentOut']['purpose'];

const PURPOSE_HINT: Record<Purpose, string> = {
  inbound_receptionist: 'Answers calls to your number: questions, bookings and messages.',
  instant_lead: 'Calls new leads back within seconds of a form or ad enquiry.',
  campaign: 'Outbound campaigns arrive with Calling (Phase 4).',
};

/** Steps 1 and 2 of the new-agent wizard: purpose and languages, with errors from the server. */
export function WizardChoices({
  purposes,
  available,
  locales,
}: {
  purposes: Purpose[];
  available: Purpose[];
  locales: Schemas['LocaleOptionOut'][];
}) {
  const state = useActionFormState();
  const values = state.values ?? {};
  const purposeError = state.fields?.purpose;
  const localeError = state.fields?.locales;
  const chosenPurpose = values.purpose ?? 'inbound_receptionist';
  // After a failed submit the server echoes the chosen languages; otherwise start with the
  // evaluated ones.
  const chosen = values.locales ? new Set(values.locales.split(',')) : null;
  return (
    <>
      <fieldset
        className="field wizard-step"
        aria-describedby={purposeError ? 'purpose-err' : undefined}
      >
        <legend>
          <span className="step-index">Step 1 of 3</span> What should it do?
        </legend>
        {purposes.map((p) => {
          const enabled = available.includes(p);
          return (
            <div className="field-check" key={p}>
              <input
                id={`purpose-${p}`}
                type="radio"
                name="purpose"
                value={p}
                defaultChecked={enabled && p === chosenPurpose}
                disabled={!enabled}
                aria-describedby={`purpose-${p}-hint`}
              />
              <span className="stack-tight">
                <label htmlFor={`purpose-${p}`}>{PURPOSE_LABEL[p]}</label>
                <span id={`purpose-${p}-hint`} className="hint">
                  {PURPOSE_HINT[p]}
                </span>
              </span>
            </div>
          );
        })}
        {purposeError ? (
          <p id="purpose-err" className="field-error">
            {purposeError}
          </p>
        ) : null}
      </fieldset>
      <fieldset
        className="field wizard-step"
        aria-describedby={localeError ? 'locales-err' : 'locales-hint'}
      >
        <legend>
          <span className="step-index">Step 2 of 3</span> Languages
        </legend>
        <p id="locales-hint" className="hint">
          Telugu and English (India) are evaluated. Planned languages fall back to the default
          language until they are evaluated.
        </p>
        {locales.map((l) => (
          <div className="field-check" key={l.code}>
            <input
              id={`wiz-locale-${l.code}`}
              type="checkbox"
              name="locales"
              value={l.code}
              defaultChecked={chosen ? chosen.has(l.code) : l.supported}
            />
            <label htmlFor={`wiz-locale-${l.code}`}>{l.label}</label>
          </div>
        ))}
        {localeError ? (
          <p id="locales-err" className="field-error">
            {localeError}
          </p>
        ) : null}
      </fieldset>
    </>
  );
}
