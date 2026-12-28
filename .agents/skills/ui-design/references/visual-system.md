# Visual system

Tokens, type, spacing, radius, elevation, motion and icons for web and Electron. Values live in code; this file names roles.

## Colour and surfaces

### Where colours come from

One TypeScript file, `packages/ui-tokens/src/index.ts`, defines every palette:

| Palette                                 | Used by                                                                      |
| --------------------------------------- | ---------------------------------------------------------------------------- |
| `darkTokens`, `lightTokens`             | Mobile (iOS system values)                                                   |
| `webDarkOverrides`, `webLightOverrides` | Merged over the mobile palettes to make `webDarkTokens` and `webLightTokens` |
| `botColors`, `botEyeColor`              | Bot identity, every surface                                                  |
| `pageKitPalette`                        | Bot-built pages only, never app chrome                                       |

`pnpm --filter @rakazo/ui-tokens generate` renders `tokens.css`. `packages/ui-web/src/styles.css`
exposes each token as a Tailwind colour (`bg-card`, `text-muted-foreground`, `border-input`).
Use those utilities. Opacity modifiers on a token (`bg-input/50`) are fine.

Dark is the default theme (`:root`). Light applies under `[data-theme="light"]`. The `dark:`
variant matches `[data-theme="dark"]`.

### Surfaces

Surfaces are opaque. Text, borders, hover and selection are ink at an opacity, so they read
the same on any surface.

| Token                        | Role                                                                  |
| ---------------------------- | --------------------------------------------------------------------- |
| `background`                 | The page                                                              |
| `sidebar`                    | App navigation                                                        |
| `dialog`                     | Modal panels (`DialogContent`)                                        |
| `card`                       | Raised blocks inside a page or dialog                                 |
| `popover`                    | Menus, popovers, command palette                                      |
| `muted`                      | Tracks and wells: segmented control track, tab list, quiet containers |
| `glass-fill`, `glass-stroke` | Floating controls over scrolling content (`.glass`)                   |

**The lightness order flips between themes.** Check both before you pick a fill.

|       | Darkest → lightest                                                 |
| ----- | ------------------------------------------------------------------ |
| Dark  | `background` = `sidebar` → `dialog` → `card` = `muted` = `popover` |
| Light | `card` = `muted` → `sidebar` → `background` = `dialog` = `popover` |

So `bg-background` on a `bg-muted` track looks raised in light mode and sunken in dark mode.
A selected item inside a track needs a dark-mode override:

```tsx
// Selected item in a muted track
"aria-pressed:bg-background aria-pressed:shadow-sm dark:aria-pressed:bg-input/50";
```

Shared Tabs does the same with `dark:data-active:bg-input/30` and a border.

### Interaction fills

| State                               | Token                                                                |
| ----------------------------------- | -------------------------------------------------------------------- |
| Hover, menu highlight, open trigger | `accent`                                                             |
| Selected in a track                 | `background` (light), `input/50` (dark)                              |
| Focus, control with a border        | `border-ring` with `ring` at 50%, 3px (`focus-visible:ring-ring/50`) |
| Focus, no border (a row, a link)    | full `ring`, 2px (`focus-visible:ring-2 focus-visible:ring-ring`)    |
| Disabled                            | `opacity-50`, or `primary-disabled` for the primary button           |
| Invalid                             | `destructive` border and ring                                        |

### Ink

`foreground` → `muted-foreground` → `faint-foreground`, strongest to quietest. Links use `link`.
Unread and working states use `unread` and `status-working`.

## Typography

System font (`font-sans`). Regular weight is 420 on macOS, where 400 reads thin. Use
`font-medium` (500) for emphasis and titles and `font-semibold` (600) sparingly.

Tailwind's default text sizes are removed. Use the scale:

| Utility         | Size / line | Use                                         |
| --------------- | ----------- | ------------------------------------------- |
| `text-caption`  | 11 / 16     | Timestamps, tiny meta                       |
| `text-label`    | 12 / 16     | Field labels, quiet group labels            |
| `text-body-sm`  | 13 / 18     | Dense controls, segmented items, table meta |
| `text-body`     | 14 / 20     | Default UI text                             |
| `text-body-lg`  | 15 / 22     | Section titles, `xl` buttons                |
| `text-heading3` | 17 / 24     | Settings section headings                   |
| `text-heading2` | 22 / 28     | Dialog and page titles                      |
| `text-heading1` | 26 / 32     | Rare, top-level headings                    |
| `text-display`  | 32 / 40     | Onboarding and empty-state heroes           |

Use `SectionHeading` (`heading`, `title`, `label` variants) for section names instead of
styling an `h3` by hand (`no-hand-styled-headings` check). Mobile uses `typeScale` in iOS points (body 17/22) and caps dynamic
type at `MAX_FONT_SCALE`.

## Spacing and layout

Tailwind's default 4px scale, with no custom spacing tokens. Common rhythm:

- Inside a control: `gap-1.5`, `px-2.5`.
- Settings rows: `px-4 py-3`. Groups: `space-y-8`.
- Dialog and panel padding: `p-6`, and `sm:px-8` for wide panels.
- Settings content column: `SETTINGS_CONTENT_WIDTH` (`max-w-2xl`, 672px). The settings
  overlay is sized to fit sidebar (200px), padding (64px) and that column.

Forms lay out with `FieldGroup`, `Field` and `FieldLabel` so every form has the same rhythm.
Never hand-space labels.

### One page edge

Text outside a group starts on the page's edge, in line with the page title, and trailing
controls end on one line.

- Headings, section titles and labels above a group or control start at its outer edge, never
  inset to the text inside it. `SettingsGroup` titles do this; a hand-built header row adds no
  padding.
- Inside a bordered group or muted card, rows are padded (`px-4`, or `px-3.5` in the Vault
  list).
- A `FieldLabel` above its control starts at the control's edge, never inset to its text.
- `Input`, `Textarea` and select triggers share one text inset, so stacked controls line up.
- A header's action button ends on the same line as the controls in the rows below.

## Radius

All radii derive from `--radius` (0.75rem): `rounded-sm` −4px, `rounded-md` −2px, `rounded-lg`
= radius, `rounded-xl` +4px, `rounded-2xl` +8px.

| Radius         | Use                                                           |
| -------------- | ------------------------------------------------------------- |
| `rounded-lg`   | Controls, segmented tracks and items, menu items              |
| `rounded-xl`   | Cards, settings groups, default dialogs                       |
| `rounded-2xl`  | Large dialogs and overlays                                    |
| `rounded-full` | Avatars, floating buttons, filter chips. Never action buttons |

## Elevation

No elevation tokens. Separation comes from surface order and borders first, shadow second.

- `border-border` (ink at low opacity) separates rows and groups.
- `ring-1 ring-foreground/10` outlines dialogs.
- `shadow-sm` lifts a selected item in a track. Larger shadows belong to popovers and menus,
  which the shadcn components already set.
- `overlay` dims behind modals.

## Motion

No motion tokens. Keep it short and functional.

| Duration       | Use                                        |
| -------------- | ------------------------------------------ |
| `duration-100` | Dialog open and close                      |
| `duration-150` | Hover and colour transitions (most common) |
| `duration-200` | Panel and disclosure movement              |

Ease out on enter. Open and close use `tw-animate-css` (`animate-in fade-in-0 zoom-in-95`).
AI moments (loading, shimmer, success) reuse `apps/web/src/components/ai/`.

## Iconography

Lucide (`lucide-react`). Default size `size-4`, `strokeWidth={1.75}` in navigation. Mirror
directional icons in RTL (`rtl:rotate-180`). An icon-only control needs an accessible name and
usually an `IconTooltip`.

- An icon-only button in a row or card uses `size="icon"` (32px, the height of an input), not
  `icon-sm` or `icon-xs`, so its hit area matches the controls beside it.
- A button carries at most one icon, at the start (`data-icon="inline-start"`). A button that
  opens a menu doesn't add a chevron when it already has an icon.
