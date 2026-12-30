import { describe, expect, it } from 'vitest';
import {
  formatDate,
  formatDay,
  formatInt,
  formatPaise,
  formatPercent,
  formatTime,
} from '../../src/lib/format';
import { NAV, isActive } from '../../src/lib/nav';

describe('locale formatting (en-IN, Asia/Kolkata, INR)', () => {
  it('groups digits the Indian way', () => {
    expect(formatInt(1234567)).toBe('12,34,567');
    expect(formatInt(0)).toBe('0');
  });

  it('formats paise as rupees exactly, never through floating display drift', () => {
    expect(formatPaise(123456789)).toBe('₹12,34,567.89');
    expect(formatPaise(5)).toBe('₹0.05');
    expect(formatPaise(-250)).toBe('-₹2.50');
  });

  it('distinguishes no data from zero', () => {
    expect(formatPercent(null)).toBe('—');
    expect(formatPercent(undefined)).toBe('—');
    expect(formatPercent(0)).toBe('0%');
    expect(formatPercent(33.333)).toBe('33.3%');
  });

  it('renders times in IST regardless of the machine time zone', () => {
    // 2026-12-30T18:45:00Z is 31 Dec 2026, 00:15 in Asia/Kolkata.
    expect(formatDate('2026-12-30T18:45:00Z')).toBe('31 Dec 2026');
    expect(formatTime('2026-12-30T18:45:00Z').replace(/\s/g, ' ')).toMatch(/^12:15 am$/i);
    expect(formatDay('2026-12-31')).toMatch(/Thu,? 31 Dec/);
  });
});

describe('navigation', () => {
  it('marks exactly one item active for each route', () => {
    for (const path of ['/app', '/app/members', '/app/developers', '/app/security']) {
      expect(NAV.filter((n) => isActive(path, n.href))).toHaveLength(1);
    }
    expect(isActive('/app/members/x', '/app/members')).toBe(true);
    expect(isActive('/app/members', '/app')).toBe(false);
  });
});
