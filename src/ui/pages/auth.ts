import { BUSINESS_TYPES } from '../../domain/orgs.ts';
import { alertBox, button, csrfField, errorSummary, field } from '../components.ts';
import { h, type Safe } from '../html.ts';
import { authLayout, doc } from '../layout.ts';
import { wordmark } from '../icons.ts';

const NOTICES: Record<string, [string, 'info' | 'success' | 'warning']> = {
  signed_out: ['You have signed out.', 'success'],
  signup: [
    'If this email can be registered, your account is ready. Sign in to continue.',
    'success',
  ],
  reset_requested: [
    'If an account exists for that email, a reset link will be sent. Email delivery is not configured in this build, so no message is sent yet.',
    'info',
  ],
  reset_done: [
    'Password updated. Sign in with your new password. Other sessions were signed out.',
    'success',
  ],
  session_expired: ['Your session ended. Sign in again.', 'info'],
  invite_login: [
    'Sign in (or create an account) with the invited email, then open the invite link again.',
    'info',
  ],
};

export function notice(code: string | null): Safe {
  const n = code ? NOTICES[code] : undefined;
  return n ? alertBox(n[1], n[0]) : h``;
}

export function loginPage(
  csrf: string,
  opts: { email?: string; error?: string; notice?: string | null; next?: string },
): string {
  return authLayout(
    'Sign in',
    h`<h1>Sign in</h1><p class="muted">Use the email and password for your workspace.</p>
${notice(opts.notice ?? null)}
${opts.error ? alertBox('danger', opts.error) : ''}
<form method="post" action="/login" novalidate>
${csrfField(csrf)}<input type="hidden" name="next" value="${opts.next ?? ''}">
${field({ label: 'Email', name: 'email', type: 'email', value: opts.email ?? '', required: true, autocomplete: 'username' })}
${field({ label: 'Password', name: 'password', type: 'password', required: true, autocomplete: 'current-password' })}
<div class="btn-row">${button('Sign in', { variant: 'primary' })}<a href="/forgot-password">Forgot password?</a></div>
</form>
<p class="muted mt-4">New to Codify Voice? <a href="/signup">Create an account</a></p>`,
  );
}

export function signupPage(
  csrf: string,
  opts: { values?: Record<string, string>; fields?: Record<string, string>; message?: string },
): string {
  const v = opts.values ?? {};
  const f = opts.fields ?? {};
  return authLayout(
    'Create account',
    h`<h1>Create your account</h1><p class="muted">You will set up your workspace next. No payment details needed; everything starts in simulation mode.</p>
${opts.fields || opts.message ? errorSummary(opts.fields, opts.message) : ''}
<form method="post" action="/signup" novalidate>
${csrfField(csrf)}
${field({ label: 'Your name', name: 'name', value: v.name, required: true, autocomplete: 'name', error: f.name, maxlength: 80 })}
${field({ label: 'Work email', name: 'email', type: 'email', value: v.email, required: true, autocomplete: 'email', error: f.email })}
${field({ label: 'Password', name: 'password', type: 'password', required: true, autocomplete: 'new-password', hint: 'At least 10 characters with letters and numbers.', error: f.password })}
${button('Create account', { variant: 'primary' })}
</form>
<p class="muted mt-4">Already have an account? <a href="/login">Sign in</a></p>`,
  );
}

export function forgotPage(csrf: string): string {
  return authLayout(
    'Reset password',
    h`<h1>Reset your password</h1><p class="muted">Enter your account email. For privacy, we show the same message whether or not an account exists.</p>
<form method="post" action="/forgot-password" novalidate>${csrfField(csrf)}
${field({ label: 'Email', name: 'email', type: 'email', required: true, autocomplete: 'email' })}
${button('Request reset link', { variant: 'primary' })}</form>
<p class="mt-4"><a href="/login">Back to sign in</a></p>`,
  );
}

export function resetPage(csrf: string, token: string, error?: string): string {
  return authLayout(
    'Choose a new password',
    h`<h1>Choose a new password</h1>${error ? alertBox('danger', error) : ''}
<form method="post" action="/reset-password" novalidate>${csrfField(csrf)}<input type="hidden" name="token" value="${token}">
${field({ label: 'New password', name: 'password', type: 'password', required: true, autocomplete: 'new-password', hint: 'At least 10 characters with letters and numbers.' })}
${button('Update password', { variant: 'primary' })}</form>`,
  );
}

const TZ_OPTIONS: Array<[string, string]> = [['Asia/Kolkata', 'India (Asia/Kolkata, IST)']];

export function onboardingPage(
  csrf: string,
  opts: {
    name: string;
    values: Record<string, unknown>;
    fields?: Record<string, string>;
    message?: string;
    creationKey: string;
  },
): string {
  const v = opts.values;
  const f = opts.fields ?? {};
  return doc(
    'Set up workspace',
    h`<main id="main" class="onboard" tabindex="-1">${wordmark()}
<p class="eyebrow mt-4">Step 1 of 1 · Workspace</p>
<h1>Welcome, ${opts.name}</h1>
<p class="subtitle">Tell us about the business. You can change these later in Settings. Your progress is saved if you leave.</p>
${opts.fields || opts.message ? errorSummary(opts.fields, opts.message) : ''}
<form method="post" action="/onboarding" novalidate>${csrfField(csrf)}<input type="hidden" name="creationKey" value="${opts.creationKey}">
<fieldset><legend>Business</legend>
${field({ label: 'Business / workspace name', name: 'orgName', value: String(v.orgName ?? ''), required: true, error: f.orgName, hint: 'Use a synthetic name while testing, e.g. "Sunrise Dental (demo)".' })}
${field({ label: 'Business type', name: 'businessType', type: 'select', value: String(v.businessType ?? 'clinic'), options: BUSINESS_TYPES.map((b) => [b, b.replace('_', ' ')] as [string, string]), error: f.businessType })}
<div class="form-grid">
${field({ label: 'Country', name: 'country', type: 'select', value: 'IN', options: [['IN', 'India']], hint: 'Only India is supported in this build.' })}
${field({ label: 'Time zone', name: 'timezone', type: 'select', value: String(v.timezone ?? 'Asia/Kolkata'), options: TZ_OPTIONS, error: f.timezone })}
</div></fieldset>
<fieldset><legend>Terms and data</legend>
<p class="muted">Codify Voice is in simulation mode: no real calls, numbers, messages or payments. You agree to use synthetic contacts only until live telephony is verified and approved for your deployment.</p>
${field({ label: 'I accept the terms and the simulation-only usage policy', name: 'acceptTerms', type: 'checkbox', checked: v.acceptTerms === true || v.acceptTerms === 'on', error: f.acceptTerms })}
</fieldset>
<fieldset><legend>Team (optional)</legend><p class="muted">You can invite teammates from Settings → Members after setup.</p></fieldset>
<div class="btn-row">${button('Create workspace', { variant: 'primary' })}${button('Save and finish later', { name: 'action', value: 'save' })}</div>
</form></main>`,
  );
}

export function invitePage(csrf: string, token: string, signedIn: boolean, error?: string): string {
  return authLayout(
    'Join workspace',
    h`<h1>Join a workspace</h1>${error ? alertBox('danger', error) : ''}
${
  signedIn
    ? h`<form method="post" action="/invite">${csrfField(csrf)}<input type="hidden" name="token" value="${token}"><p>Accept this invitation with your signed-in account. The invitation only works for the email it was sent to.</p>${button('Accept invitation', { variant: 'primary' })}</form>`
    : h`<p>Sign in or create an account with the invited email address, then open the invite link again.</p><div class="btn-row"><a class="btn btn-primary" href="/login">Sign in</a><a class="btn btn-secondary" href="/signup">Create account</a></div>`
}`,
  );
}
