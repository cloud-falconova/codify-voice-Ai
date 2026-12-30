import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { contrastRatio } from '../../src/theme/contrast.ts';
import { brand, contrastPairs, tokens, tokensCss } from '../../src/theme/tokens.ts';

test('brand palette is exactly the selected three colors', () => {
  assert.deepEqual(brand, { ivory: '#F3F0E8', charcoal: '#303B3B', orange: '#F4510B' });
  assert.equal(tokens.canvas, brand.ivory);
  assert.equal(tokens['action-primary'], brand.charcoal);
  assert.equal(tokens['accent-icon'], brand.orange);
});

test('documented brand contrast ratios match the spec', () => {
  assert.equal(contrastRatio(brand.charcoal, brand.ivory).toFixed(2), '10.16');
  assert.equal(contrastRatio(brand.orange, brand.ivory).toFixed(2), '3.06');
  assert.equal(contrastRatio(brand.orange, brand.charcoal).toFixed(2), '3.32');
  assert.equal(contrastRatio('#161C1C', brand.orange).toFixed(2), '4.95');
  assert.ok(
    contrastRatio(brand.orange, brand.ivory) < 4.5,
    'orange must not be used as small text on ivory',
  );
});

test('every declared token pairing meets its WCAG threshold', () => {
  for (const p of contrastPairs) {
    const r = contrastRatio(tokens[p.fg], tokens[p.bg]);
    assert.ok(r >= p.min, `${p.fg} on ${p.bg} (${p.use}) is ${r.toFixed(2)} < ${p.min}`);
  }
});

test('CSS only references declared tokens', () => {
  const css = readFileSync(new URL('../../public/app.css', import.meta.url), 'utf8');
  const declared = new Set(Object.keys(tokens));
  for (const m of css.matchAll(/var\(--([a-z-]+)\)/g))
    assert.ok(declared.has(m[1]), `undeclared token --${m[1]}`);
  assert.ok(tokensCss().includes('--brand-orange: #F4510B;'));
});
