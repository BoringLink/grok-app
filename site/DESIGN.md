# Grok App site — DESIGN.md

Design contract for `site/`. Derived from the xAI entry in
[VoltAgent/awesome-design-md](https://github.com/VoltAgent/awesome-design-md/blob/main/design-md/x.ai/DESIGN.md)
(`design-md/x.ai/DESIGN.md`), adapted for Grok App. The reference is an
independent analysis of publicly visible values; it is not affiliated with xAI.

## Visual theme

An engineered, unmarketed surface: one near-black canvas, white outline pills,
weight-400 display type with tight negative tracking, uppercase mono eyebrows,
and hairline borders in place of shadows. Warm and cool accents appear only in
small illustrations, icons, and status dots. The site has no light mode.

## Tokens

```yaml
colors:
  canvas: "#0a0a0a"          # only page surface
  canvas-soft: "#1a1c20"     # hovered nav rows, secondary surfaces
  canvas-card: "#191919"     # feature cards
  hairline: "#212327"        # 1px dividers and card borders
  hairline-strong: "#2f3236"
  ink: "#ffffff"             # display text, primary fill
  body: "#dadbdf"            # supporting copy
  mute: "#7d8187"            # captions, fine print
  mute-deep: "#5f6268"
  accent-sunset: "#ff7a17"
  accent-dusk: "#7c3aed"
  accent-twilight: "#c4b5fd"
  accent-breeze: "#a0c3ec"

type:
  sans: "Inter, system-ui, -apple-system, sans-serif"
  mono: "Geist Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
  display: "clamp(48px, 8.6vw, 104px) / 0.96 / -0.045em / 400"
  section: "clamp(36px, 4.6vw, 60px) / 1.02 / -0.035em / 400"
  lead: "18px / 1.55 / 400"
  body: "16px / 1.6 / 400"
  caption-mono: "11px / 0.16em uppercase"

shape:
  radius: 8px                # cards and panels
  pill: 9999px               # every button, chip, and small control

spacing:
  base: 4px
  section: 120px desktop / 80px mobile
  card: 28px
```

## Components

- **Button** — 9999px pill. Default: transparent fill, `1px solid rgba(255,255,255,.25)`,
  white label. Primary: white fill, `#0a0a0a` label. Hover raises the border to
  `rgba(255,255,255,.45)` or swaps to `#1a1c20`.
- **Card** — `#191919`, `1px solid #212327`, `8px` radius, `28px` padding, no
  shadow. Index numeral in mono at the top right.
- **Section** — separated by a single top hairline. Eyebrow (mono, uppercase,
  tracked) precedes every section headline.
- **Panel** — `#141415` with a mono title bar and hairline dividers, used for the
  diff, bridge, and product mockups.
- **Nav** — sticky, 64px, `rgba(10,10,10,.82)` with backdrop blur, bottom
  hairline. Links are 14px and gain a 1px underline on hover.
- **Chips** — outline pills in mono 10.5px; used for IM channels and metadata.

## Rules

**Do**

- Keep `#0a0a0a` as the only page surface.
- Set display headlines at weight 400 with negative tracking.
- Use pills for every interactive shape.
- Use hairline borders for elevation.
- Use the mono face for eyebrows, labels, counters, and metadata.
- Reserve accents for dots, icons, tiny travel animations, and illustration.
- Keep the layout on a 1200px container with a 4px spacing base.

**Don't**

- Don't add a light theme or a second skin.
- Don't bold display headlines.
- Don't fill every CTA white; the white pill is the primary action only.
- Don't add drop shadows, glass cards, or neon glows.
- Don't put gradients behind the hero.
- Don't use accent colors for large bands or body text.
- Don't introduce a second sans family or a third typeface.

## Responsive

- Breakpoints: 1080px (cards 3→2, tighter split gutters), 900px (nav collapses
  to a menu, splits stack), 760px (cards 1-up, section padding 80px, app mock
  loses its sidebar), 520px (full-width hero CTAs, single-column download links).
- Touch targets stay at least 44px tall on mobile.
- Motion is limited to 14px fade-ups on scroll and two small loops (status dot,
  bridge travel). `prefers-reduced-motion` disables all of it.
