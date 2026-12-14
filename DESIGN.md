---
# Normative token names and roles. Values live in code; this file never copies them.
sources:
  colors: packages/ui-tokens/src/index.ts # webDarkTokens / webLightTokens (web, Electron); darkTokens / lightTokens (mobile)
  colors-css: packages/ui-tokens/src/tokens.css # generated, do not edit
  tailwind-theme: packages/ui-web/src/styles.css # @theme: type scale, radius, color utilities
  sizes: packages/ui-tokens/src/layout.ts # control and row heights, corner radii (web reads control heights through packages/ui-web/src/lib/control-size.ts)
  icons: packages/ui-tokens/src/icons.ts # icon roles: the web's Lucide name, mobile's SF Symbol, Exact's symbol
  components: packages/ui-web/src/components/ui
default-theme: dark
surfaces: # bottom to top in dark mode; see "Surfaces" for light
  - background # page
  - sidebar # app navigation (same fill as background in dark)
  - dialog # modal panels
  - card # raised blocks, also muted and popover
fills:
  muted: tracks, wells, quiet containers
  accent: hover and pressed fill (ink at low opacity)
  secondary: quiet button fill
  input: control borders and dark-mode selected fills
ink:
  foreground: primary text
  muted-foreground: secondary text
  faint-foreground: tertiary text
  primary: the one strong action (ink, not a hue)
status: [destructive, success, warning]
identity: botColors # the only hues in app chrome
type-scale: [caption, label, body-sm, body, body-lg, heading3, heading2, heading1, display]
control-sizes: [xs, sm, default, lg, xl]
radius: [sm, md, lg, xl, 2xl] # all derived from --radius
---

# Autobots design

The token roles above are the machine-readable summary; values live in the files under `sources`.
How to build and check UI is the [ui-design skill](.agents/skills/ui-design/SKILL.md), with
[components](.agents/skills/ui-design/references/components.md) and the
[visual system](.agents/skills/ui-design/references/visual-system.md). If they and the code
disagree, the code is the source of truth and the skill should be fixed.

## Known gaps

These need a decision from maintainers rather than a code change:

- No elevation or motion tokens. The skill's elevation and motion conventions describe current usage; tokens would only
  be worth adding once a second value is needed for the same role.
- Light-theme `card` and `muted` are darker than `background`, the opposite of dark, where they
  are lighter. Worth a deliberate decision rather than a per-component fix.

Tinted boxes that stay hand-built on purpose, because `Notice` (a message in a box) doesn't fit:

- The account deletion container holds the final form, not just a message.
- The MCP servers error wraps `ErrorNotice`, which adds a troubleshooting link.
- The computer screen's send error is an edge-to-edge strip across the pane.
- The composer error is an animated strip above the message box, with its own actions.

`destructive` buttons and menu items were all checked: each one confirms an action, sits in a
menu, or ends or declines a call, so none needs the neutral treatment.
