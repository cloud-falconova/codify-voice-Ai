import assert from 'node:assert/strict';
import { test } from 'node:test';
import { billableSeconds, callChargePaise, formatInr } from '../../src/lib/money.ts';
import { maskPhone, normalizePhone } from '../../src/lib/phone.ts';
import {
  defaultBusinessHours,
  hoursFromText,
  hoursToText,
  isValidTimeZone,
  isWithinHours,
  nextOpenAt,
} from '../../src/lib/time.ts';
import { csvCell, parseCsv, toCsv } from '../../src/lib/csv.ts';
import {
  canonicalJson,
  decrypt,
  encrypt,
  hashPassword,
  verifyPassword,
} from '../../src/lib/crypto.ts';
import { redact } from '../../src/lib/log.ts';
import { parseNested } from '../../src/http/forms.ts';
import { escapeHtml, h, raw } from '../../src/ui/html.ts';

test('money: integer paise formatting and rounding', () => {
  assert.equal(formatInr(0), '₹0.00');
  assert.equal(formatInr(123456), '₹1,234.56');
  assert.equal(formatInr(10000000), '₹1,00,000.00');
  assert.equal(formatInr(-150), '−₹1.50');
  assert.throws(() => formatInr(1.5));
  assert.equal(billableSeconds(0, 6), 0);
  assert.equal(billableSeconds(1, 6), 6);
  assert.equal(billableSeconds(6, 6), 6);
  assert.equal(billableSeconds(7, 6), 12);
  assert.equal(callChargePaise(60, 150, 1), 150);
  assert.equal(callChargePaise(61, 150, 1), 153, '152.5 rounds up');
  assert.equal(callChargePaise(1, 150, 60), 150, 'per-minute increment');
  assert.equal(callChargePaise(0, 150, 1), 0);
});

test('phone: E.164 normalization and masking', () => {
  assert.equal(normalizePhone('9876543210'), '+919876543210');
  assert.equal(normalizePhone('+91 98765 43210'), '+919876543210');
  assert.equal(normalizePhone('09876543210'), '+919876543210');
  assert.equal(normalizePhone('0091-9876543210'), '+919876543210');
  assert.equal(normalizePhone('12345'), null);
  assert.equal(normalizePhone('+91 0123456789'), null);
  assert.equal(normalizePhone('call me'), null);
  assert.equal(maskPhone('+919876543210'), '+91••••••3210');
});

test('time: IANA validation, hours and next opening', () => {
  assert.ok(isValidTimeZone('Asia/Kolkata'));
  assert.ok(!isValidTimeZone('Mars/Base'));
  const h = defaultBusinessHours();
  assert.ok(isWithinHours(new Date('2026-01-07T05:30:00Z'), 'Asia/Kolkata', h)); // Wed 11:00 IST
  assert.ok(!isWithinHours(new Date('2026-01-07T15:30:00Z'), 'Asia/Kolkata', h)); // Wed 21:00 IST
  const next = nextOpenAt(new Date('2026-01-07T15:30:00Z'), 'Asia/Kolkata', h)!;
  assert.equal(next.toISOString(), '2026-01-08T03:30:00.000Z'); // Thu 09:00 IST
  const sunday = nextOpenAt(new Date('2026-01-11T05:30:00Z'), 'Asia/Kolkata', h)!; // Sun
  assert.equal(sunday.toISOString(), '2026-01-12T03:30:00.000Z');
  assert.deepEqual(hoursFromText(hoursToText(h)), h);
  assert.equal(typeof hoursFromText('mon 18:00-09:00'), 'string');
  assert.equal(typeof hoursFromText('funday 09:00-10:00'), 'string');
});

test('csv: quoting and formula-injection protection', () => {
  assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(csvCell('+91 98'), "'+91 98");
  assert.equal(csvCell('a,b'), '"a,b"');
  const csv = toCsv(['a', 'b'], [['1', 'x"y']]);
  assert.deepEqual(parseCsv(csv), [
    ['a', 'b'],
    ['1', 'x"y'],
  ]);
});

test('crypto: password hashing, AES-GCM secrets, canonical JSON', async () => {
  const hsh = await hashPassword('password1234');
  assert.ok(await verifyPassword('password1234', hsh));
  assert.ok(!(await verifyPassword('wrong-pass1', hsh)));
  const key = Buffer.alloc(32, 7);
  const ct = encrypt(key, 'whsec_secret');
  assert.ok(!ct.includes('whsec'));
  assert.equal(decrypt(key, ct), 'whsec_secret');
  assert.throws(() => decrypt(Buffer.alloc(32, 8), ct));
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
});

test('log redaction removes secrets, phones and emails', () => {
  const out = JSON.stringify(
    redact({
      password: 'x',
      token: 'y',
      note: 'call +91 98765 43210 or a@b.com',
      nested: { apiKey: 'k' },
    }),
  );
  assert.ok(
    !out.includes('98765') &&
      !out.includes('a@b.com') &&
      !out.includes('"x"') &&
      !out.includes('"k"'),
  );
});

test('forms: nested bracket parsing and prototype-pollution guard', () => {
  const p = parseNested(
    new URLSearchParams(
      'a[0][b]=1&a[1][b]=2&x[y]=z&__proto__[polluted]=1&c[constructor][prototype][p]=1',
    ),
  );
  assert.deepEqual(p.a, [{ b: '1' }, { b: '2' }]);
  assert.deepEqual(p.x, { y: 'z' });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  const multi = parseNested(new URLSearchParams('locales=te-IN&locales=en-IN'));
  assert.deepEqual(multi.locales, ['te-IN', 'en-IN']);
});

test('html: templates escape by default', () => {
  assert.equal(escapeHtml('<a "x">'), '&lt;a &quot;x&quot;&gt;');
  assert.equal(h`<p>${'<script>'}</p>`.value, '<p>&lt;script&gt;</p>');
  assert.equal(h`<p>${raw('<b>')}</p>`.value, '<p><b></p>');
});
