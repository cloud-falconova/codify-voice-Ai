import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { contrastRatio } from '../../src/theme/contrast';
import { brand, contrastPairs, tokens } from '../../src/theme/tokens';

describe('brand tokens', () => {
  it('keeps the selected three-colour palette', () => {
    expect(brand).toEqual({ ivory: '#F3F0E8', charcoal: '#303B3B', orange: '#F4510B' });
  });

  it('meets WCAG thresholds for every declared pairing', () => {
    for (const p of contrastPairs) {
      expect(
        contrastRatio(tokens[p.fg], tokens[p.bg]),
        `${p.fg} on ${p.bg}`,
      ).toBeGreaterThanOrEqual(p.min);
    }
  });

  it('uses the same values in globals.css as the typed tokens', () => {
    const css = readFileSync(
      new URL('../../app/globals.css', import.meta.url),
      'utf8',
    ).toLowerCase();
    for (const name of [
      'canvas',
      'surface',
      'text',
      'text-muted',
      'accent-icon',
      'accent-text',
      'focus',
    ] as const) {
      expect(css).toContain(`--${name}: ${tokens[name].toLowerCase()};`);
    }
  });
});
