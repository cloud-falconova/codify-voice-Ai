/**
 * Single typed source of truth for the Codify Voice palette.
 * Brand colors are fixed by product decision: ivory #F3F0E8, charcoal #303B3B, orange #F4510B.
 * Every other value is a derived neutral/tint verified in test/unit/theme.test.ts.
 */
export const brand = {
  ivory: '#F3F0E8',
  charcoal: '#303B3B',
  orange: '#F4510B',
} as const;

export const tokens = {
  'brand-ivory': brand.ivory,
  'brand-charcoal': brand.charcoal,
  'brand-orange': brand.orange,
  canvas: brand.ivory,
  surface: '#FBFAF6',
  'surface-subtle': '#EAE6DC',
  'surface-hover': '#E4DFD3',
  border: '#D9D5CA',
  'border-strong': '#8A8F87',
  text: brand.charcoal,
  'text-muted': '#596565',
  'surface-inverse': brand.charcoal,
  'surface-inverse-raised': '#3B4747',
  'text-inverse': brand.ivory,
  'text-inverse-muted': '#C9C5BB',
  'action-primary': brand.charcoal,
  'action-primary-hover': '#1F2828',
  'action-primary-text': brand.ivory,
  'action-secondary': '#FBFAF6',
  'action-secondary-border': brand.charcoal,
  'action-secondary-text': brand.charcoal,
  'action-disabled': '#E4E0D6',
  'action-disabled-text': '#525959',
  'accent-icon': brand.orange,
  'accent-tint': '#FCE6DA',
  'accent-surface': brand.orange,
  'accent-on-surface': '#161C1C',
  /** Darker orange derivative for small accent TEXT on ivory/surface (≥4.5:1). */
  'accent-text': '#B33A06',
  focus: '#1F5FBF',
  'success-text': '#1E6B3A',
  'success-surface': '#E1F0E4',
  'warning-text': '#7A4E00',
  'warning-surface': '#F7EBCB',
  'danger-text': '#A61B1B',
  'danger-surface': '#F6DEDB',
  'danger-action': '#A61B1B',
  'danger-action-text': '#FFFFFF',
  'info-text': '#22506E',
  'info-surface': '#DCE8EF',
} as const;

export type TokenName = keyof typeof tokens;

/**
 * Non-colour design tokens. CSS custom properties in app/globals.css mirror these names; the
 * unit test asserts they stay in sync.
 */
export const space = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 24, 6: 32, 7: 48, 8: 64 } as const;
export const radius = { sm: 8, md: 12, lg: 16, pill: 999 } as const;
/** Type scale (px): 14 small, 16 body, 20/24 section titles, 32 page heading, 40 display. */
export const typeScale = { sm: 14, body: 16, lg: 20, xl: 24, h1: 32, display: 40 } as const;
export const motion = {
  fast: 120,
  base: 180,
  slow: 260,
  easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
} as const;
/** Breakpoints the layouts are designed and tested at (px). */
export const breakpoints = [360, 390, 768, 1024, 1280, 1440] as const;

/** Pairs that carry ordinary text (4.5:1) or non-text indicators / large text (3:1). */
export const contrastPairs: Array<{
  fg: TokenName;
  bg: TokenName;
  min: number;
  use: string;
}> = [
  { fg: 'text', bg: 'canvas', min: 4.5, use: 'body text on canvas' },
  { fg: 'text', bg: 'surface', min: 4.5, use: 'body text on cards' },
  { fg: 'text', bg: 'surface-subtle', min: 4.5, use: 'text on subtle surface' },
  { fg: 'text', bg: 'surface-hover', min: 4.5, use: 'hovered rows' },
  { fg: 'text', bg: 'accent-tint', min: 4.5, use: 'selected row / tinted chip' },
  { fg: 'text-muted', bg: 'canvas', min: 4.5, use: 'muted text on canvas' },
  { fg: 'text-muted', bg: 'surface', min: 4.5, use: 'muted text on cards' },
  { fg: 'text-muted', bg: 'surface-subtle', min: 4.5, use: 'muted text on subtle' },
  { fg: 'text-inverse', bg: 'surface-inverse', min: 4.5, use: 'ivory on charcoal cards' },
  { fg: 'text-inverse-muted', bg: 'surface-inverse', min: 4.5, use: 'muted on charcoal' },
  { fg: 'text-inverse', bg: 'surface-inverse-raised', min: 4.5, use: 'charcoal raised' },
  { fg: 'action-primary-text', bg: 'action-primary', min: 4.5, use: 'primary button' },
  { fg: 'action-primary-text', bg: 'action-primary-hover', min: 4.5, use: 'primary hover' },
  { fg: 'action-secondary-text', bg: 'action-secondary', min: 4.5, use: 'secondary button' },
  { fg: 'action-disabled-text', bg: 'action-disabled', min: 4.5, use: 'disabled button label' },
  { fg: 'accent-on-surface', bg: 'accent-surface', min: 4.5, use: 'dark ink on orange card' },
  { fg: 'accent-text', bg: 'canvas', min: 4.5, use: 'accent text on canvas' },
  { fg: 'accent-text', bg: 'surface', min: 4.5, use: 'accent text on cards' },
  { fg: 'success-text', bg: 'success-surface', min: 4.5, use: 'success badge' },
  { fg: 'warning-text', bg: 'warning-surface', min: 4.5, use: 'warning badge' },
  { fg: 'danger-text', bg: 'danger-surface', min: 4.5, use: 'error badge' },
  { fg: 'info-text', bg: 'info-surface', min: 4.5, use: 'info badge' },
  { fg: 'danger-action-text', bg: 'danger-action', min: 4.5, use: 'destructive button' },
  { fg: 'danger-text', bg: 'surface', min: 4.5, use: 'inline field error' },
  { fg: 'focus', bg: 'canvas', min: 3, use: 'focus ring on canvas' },
  { fg: 'focus', bg: 'surface', min: 3, use: 'focus ring on cards' },
  { fg: 'text-inverse', bg: 'focus', min: 3, use: 'focus ring next to charcoal (via ivory gap)' },
  { fg: 'border-strong', bg: 'surface', min: 3, use: 'form control borders' },
  { fg: 'accent-icon', bg: 'canvas', min: 3, use: 'orange icons / indicators on ivory' },
  { fg: 'accent-icon', bg: 'surface-inverse', min: 3, use: 'orange indicator on charcoal' },
  { fg: 'action-secondary-border', bg: 'surface', min: 3, use: 'secondary button border' },
];

export function tokensCss(): string {
  const vars = Object.entries(tokens)
    .map(([k, v]) => `  --${k}: ${v};`)
    .join('\n');
  return `:root {\n${vars}\n}\n`;
}
