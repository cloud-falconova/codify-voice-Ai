import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { COPYRIGHT, CREDIT } from '../../src/lib/brand';
import { echo, fieldErrors, safeNext } from '../../src/lib/forms';
import { clientIpFrom } from '../../src/lib/proxy';
import {
  csrfToken,
  csrfValid,
  parsePendingMfa,
  parseSession,
  seal,
  unseal,
} from '../../src/server/session';

const key = randomBytes(32);
const other = randomBytes(32);
const data = { at: 'access', rt: 'refresh', exp: Date.now() + 60_000, sid: 'sid-1' };

describe('sealed session cookie', () => {
  it('round-trips and hides its contents', () => {
    const sealed = seal(data, 'session', key);
    expect(sealed).not.toContain('refresh');
    expect(parseSession(sealed, key)).toEqual(data);
  });

  it('rejects tampering, other keys and other purposes', () => {
    const sealed = seal(data, 'session', key);
    const parts = sealed.split('.');
    parts[2] = `${parts[2]!.slice(0, -2)}${parts[2]!.endsWith('A') ? 'BB' : 'AA'}`;
    expect(parseSession(parts.join('.'), key)).toBeNull();
    expect(parseSession(sealed, other)).toBeNull();
    expect(unseal(sealed, 'mfa', key)).toBeNull();
    expect(parseSession('v1.garbage', key)).toBeNull();
    expect(parseSession(undefined, key)).toBeNull();
    expect(parseSession(seal({ at: 1 }, 'session', key), key)).toBeNull();
  });

  it('expires pending MFA challenges', () => {
    expect(
      parsePendingMfa(seal({ mfa: 't', exp: Date.now() + 1000 }, 'mfa', key), key),
    ).not.toBeNull();
    expect(parsePendingMfa(seal({ mfa: 't', exp: Date.now() - 1 }, 'mfa', key), key)).toBeNull();
  });
});

describe('csrf synchronizer token', () => {
  it('is bound to the session and the key', () => {
    const t = csrfToken('sid-1', key);
    expect(csrfValid('sid-1', t, key)).toBe(true);
    expect(csrfValid('sid-2', t, key)).toBe(false);
    expect(csrfValid('sid-1', t, other)).toBe(false);
    expect(csrfValid('sid-1', '', key)).toBe(false);
    expect(csrfValid('sid-1', null, key)).toBe(false);
  });
});

describe('form helpers', () => {
  it('never echoes secrets back into forms', () => {
    const f = new FormData();
    f.set('email', 'a@b.co');
    f.set('password', 'secret');
    f.set('code', '123456');
    f.set('csrf', 'x');
    expect(echo(f)).toEqual({ email: 'a@b.co' });
  });

  it('maps API field names', () => {
    expect(fieldErrors({ workspace_name: 'Too short' }, { workspace_name: 'workspace' })).toEqual({
      workspace: 'Too short',
    });
    expect(fieldErrors(undefined)).toBeUndefined();
  });

  it('allows only same-site relative redirects', () => {
    expect(safeNext('/app/members')).toBe('/app/members');
    for (const bad of ['https://evil.example', '//evil.example', '/\\evil.example', '', null]) {
      expect(safeNext(bad)).toBe('/app');
    }
  });
});

describe('client address from trusted proxies only', () => {
  it('ignores X-Forwarded-For unless proxies are configured', () => {
    expect(clientIpFrom('1.2.3.4', 0)).toBeUndefined();
    expect(clientIpFrom(null, 1)).toBeUndefined();
  });

  it('takes the entry our outermost trusted proxy appended, not client-written ones', () => {
    // The client claimed 6.6.6.6; the load balancer appended the real peer 203.0.113.9.
    expect(clientIpFrom('6.6.6.6, 203.0.113.9', 1)).toBe('203.0.113.9');
    expect(clientIpFrom('6.6.6.6, 203.0.113.9, 10.0.0.2', 2)).toBe('203.0.113.9');
    expect(clientIpFrom('203.0.113.9', 2)).toBeUndefined();
    expect(clientIpFrom('not-an-ip', 1)).toBeUndefined();
  });
});

describe('approved branding', () => {
  it('uses the owner-approved copy exactly', () => {
    expect(COPYRIGHT).toBe('© Falconova. All rights reserved.');
    expect(CREDIT).toBe('Developed by Jay Kakarla');
  });
});
