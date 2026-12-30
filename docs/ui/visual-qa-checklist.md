# Visual QA checklist (requirements v1.1 U2, U11)

Run on every screen at 360, 390, 768, 1024, 1280 and 1440 px, at 200 % zoom, and in landscape on a
phone. Screenshots from CI (`web-screenshots`, `stack-screenshots` artifacts) are the evidence. A
release fails on any unchecked item marked **gate**.

## Tokens and palette
- [ ] Ivory `#F3F0E8` is the dominant canvas; charcoal `#303B3B` carries text, the rail and selected
      panels; orange `#F4510B` appears only as indicators and key icons, never as small text.
- [ ] Colours come from tokens (`src/theme/tokens.ts` ↔ `app/globals.css`); `theme.test.ts` passes. **gate**
- [ ] Semantic colours (success, warning, danger, info) always pair with text or an icon shape.

## Type and rhythm
- [ ] Display face Anek Latin for headings, Noto Sans + Noto Sans Telugu for body; Telugu renders
      without tofu in names and workspace titles.
- [ ] Scale: 14 small, 16 body, 20/24 section, 32 page heading; numbers in KPIs and tables use
      tabular figures.
- [ ] Spacing on the 4/8 px grid; card padding 24 px; gutters 16–32 px; no off-grid offsets.
- [ ] Headings balance (`text-wrap: balance`); no orphaned single words in titles at any width.

## Controls (restrained neumorphism)
- [ ] Buttons: raised at rest, inset when pressed or `aria-pressed="true"`; text contrast ≥ 4.5:1;
      edge visible on ivory. **gate**
- [ ] Inputs and search: inset, 1 px visible border, 44 px minimum height, visible focus ring. **gate**
- [ ] Disabled controls are distinguishable and still legible (≥ 4.5:1 label).
- [ ] Touch targets ≥ 44 × 44 px on touch layouts; no hover-only actions. **gate**

## Layout and responsiveness
- [ ] No horizontal page overflow at any tested width (asserted in Playwright). **gate**
- [ ] Rail: expanded shows logo and labels; collapsed shows mark, icons, tooltips; < 1024 px it
      becomes a drawer.
- [ ] Widget grid: 4 columns ≥ 1280, 3 at 1024–1279, 2 at 768–1023, 1 below 768; content adapts
      without shrinking text below 14 px.
- [ ] Tables become stacked rows below 768 px without hiding values.
- [ ] Sticky top bar never covers a focused element.

## Motion
- [ ] Only transform/opacity animate; timings 120/180/260 ms; nothing delays input.
- [ ] `prefers-reduced-motion: reduce` removes entrance, dialog and counter animation. **gate**
- [ ] Counters animate on client navigation and updates; the accessible text is the final value.

## States and feedback
- [ ] Every async action shows pending text ("Working…", "Saving…", "Searching…") and a persistent,
      announced result; errors say what happened and what to do next. **gate**
- [ ] Zero is "0"; missing denominators are "—", never "0 %". **gate**
- [ ] Widgets without data say which phase delivers them; no invented numbers. **gate**
- [ ] Freshness time is shown in IST; offline and stale states are explicit.

## Accessibility
- [ ] axe WCAG 2.2 AA clean on every route and open dialog (Playwright). **gate**
- [ ] Keyboard: skip link, logical tab order, menus (↑/↓/Escape), dialogs trap focus and return it,
      chart columns reachable, drag has button alternatives. **gate**
- [ ] Screen readers: charts have a text table; icons are hidden or labelled; status regions announce
      results.

## Footer
- [ ] Exactly "© Falconova. All rights reserved." and "Developed by Jay Kakarla" on the public
      website, authentication pages, the customer Agent Panel and (when built) the SaaS Admin
      console, from `src/lib/brand.ts`. **gate**
