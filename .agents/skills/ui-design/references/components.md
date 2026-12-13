# Components

Web and Electron use shadcn/ui (style `base-nova`) on Base UI, vendored into
`packages/ui-web/src/components/ui` from the official registry only:

```bash
pnpm exec shadcn add <component>
```

Reuse these before writing anything by hand. `pnpm checks` rejects some hand-rolled copies.

### Control sizes

`Button`, `Input`, `InputGroup`, `SelectTrigger` and `OptionSelect` take height from the `size`
prop only (`control-size.ts`), so controls side by side line up:

| Size      | Height | Square    |
| --------- | ------ | --------- |
| `xs`      | 24     | `icon-xs` |
| `sm`      | 28     | `icon-sm` |
| `default` | 32     | `icon`    |
| `lg`      | 36     | `icon-lg` |
| `xl`      | 48     |           |

### Button

| Variant                 | Use                                                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| `default`               | The one primary action on a screen (ink fill)                                            |
| `secondary`             | Row actions, header actions, Edit, Rename, Change password. The usual choice             |
| `outline`               | Rare: a secondary action that needs an edge on a busy surface                            |
| `ghost`                 | Toolbars and icon-only actions                                                           |
| `text`                  | Inline action that reads as text                                                         |
| `link`                  | Navigation inside copy                                                                   |
| `destructive-secondary` | Remove, delete, leave or disconnect on an ordinary page: neutral, red on hover and press |
| `destructive`           | The confirming button in a destructive confirmation (tinted red)                         |
| `floating`              | Pill over scrolling content (glass)                                                      |

One `default` button per view. Destructive actions go in menus or the bottom of an edit form,
not repeated per row.

**The buttons that end a form or a record go in `FormActions`.** Its `destructive` slot holds
Remove, Delete, Disconnect, Leave or Reset alone at the start, away from the rest. Every other
button sits at the end with the primary last, as in a dialog footer:
`[Delete] … [Cancel] [Save]`, or just `… [Cancel] [Save]`. In an inline confirmation ("Remove
this login?") the confirming button is that step's primary, so it goes last with Cancel before
it. A button that asks for a second click in place ("Confirm delete") stays where it is, so the
second click lands where the first did. Dialogs keep `DialogFooter`, which already orders them
this way.

**Destructive actions stay neutral until you reach for them.** A page lined with red text reads
as an alarm. On ordinary pages:

- A labelled button uses `destructive-secondary` with an icon that says what happens: `Trash2`
  for remove and delete, `LogOut` for leave, `Unplug` for disconnect. Don't use a trash can for
  actions that delete nothing.
- An icon-only button (a trash can at the end of a row) is `ghost` with `text-muted-foreground`
  and a red hover and press tint.
- Red at rest is for the confirmation step: the `destructive` button in an `AlertDialog`, or a
  danger container that holds the final form (deleting an account).

### Choosing between similar controls

| Need                                                   | Use                             | Not                                  |
| ------------------------------------------------------ | ------------------------------- | ------------------------------------ |
| Pick one of a fixed list                               | `OptionSelect`                  | Native `<select>` (check rejects it) |
| Pick one of 2–4 short options, all visible             | Segmented control               | Radio group                          |
| Switch views of the same content                       | `Tabs`                          | Segmented control                    |
| On or off, applies at once                             | `Switch`                        | Checkbox                             |
| Agree or select in a form                              | `Checkbox`                      | Switch                               |
| Confirm a destructive action                           | `AlertDialog` (`ConfirmDialog`) | `Dialog`                             |
| Transient result                                       | `toast` (sonner)                | Inline banner                        |
| A save or action that failed                           | `useSave({ failed })` toast     | Red text under the button            |
| A status or failure that stays until something changes | `Notice`                        | Bare coloured text                   |
| A field whose value is invalid                         | `FieldError` under the field    | Bare coloured text                   |
| Nothing here yet                                       | `Empty`                         | Custom text block                    |

A save or other finished action confirms with `toast.success` ("Saved"), never an inline
checkmark beside the button. A failed one is a toast too: pass `failed` to `useSave` (or call
`toast.error(errorText(error, fallback))` outside it), which shows the server's reason when it has
one for the user. Keep a failure on screen only when it stays true until something changes: a
read that failed or a misconfigured provider is a `Notice`, an invalid field a `FieldError`
(`no-hand-error-text` check). `SuccessPop` is only for AI moments in chat, such as a setup card
that finished.

### Segmented control

`ToggleGroup` with `variant="segmented"` draws the muted track, and its items take the selected
style, including the lighter dark-mode fill. Use `size="sm"` (28px) beside other small controls.
Layout classes (`grid grid-cols-N`, `w-full`) are the only ones you add.

```tsx
<ToggleGroup variant="segmented" spacing={1} className="grid grid-cols-3" value={[value]}>
  <ToggleGroupItem value="a">A</ToggleGroupItem>
```

A standalone `Toggle` in a hand-built track takes `variant="segmented"` too.

### Dialog

`DialogContent` sizes: `default` (`max-w-sm`, confirmations and short forms), `md` 600px,
`lg` 760×680, `xl` 920×680, `2xl` 1080×760. Large sizes use `bg-dialog`, `rounded-2xl` and their
own scroll panes. Every dialog has a `DialogTitle`. Add a `DialogDescription` only when the
title alone doesn't say what happens.

### Notice

`Notice` (`apps/web/src/components/Notice.tsx`) is a tinted message box with `error`, `warning`
and `success` tones. The tone's icon carries the colour, the text stays `foreground`, and errors
render with `role="alert"` and the others with `role="status"`. Put it next to what it is about
(a provider error inside the provider section), not at the top of the page.

```tsx
{
  error ? <Notice tone="error">{error}</Notice> : null;
}
```

### Settings

Settings screens build from `apps/web/src/components/settings/SettingsRows.tsx`, inside
`SETTINGS_CONTENT_WIDTH`, and hand-build no bordered surface (`settings-surfaces` check):

| Component            | Use                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `SettingsGroup`      | A titled, bordered list of rows; `as="ul"` or `"ol"` when its children are items               |
| `SettingsRow`        | Label and description, control beside them, wrapping when narrow; `labelFor` names the control |
| `SettingsSwitchRow`  | A setting that is on or off, with its label and description wired to the switch                |
| `SettingsListRow`    | A row that opens a page of its own, with a chevron                                             |
| `SettingsCard`       | A bordered block of content that is not rows: a plan, a usage summary                          |
| `SettingsPageHeader` | The top of a page opened in place of a list, with Back                                         |

- A group's title is `SectionHeading` `heading`, drawn by `SettingsGroup`. Every group in Settings
  uses it; `label` is only for a quiet label inside a card.
- Prefer rows (label left, control right) to a stacked form. A setting's longer setup (an API
  key, server fields, sign-in) goes inside its row's children, under the label.
- Selects in a row get a fixed width (`w-56`) so rows line up. Switches sit at the end of the row.
- Icon-only buttons in rows and lists are `size="icon"` (`settings-icon-button-size` check).
- A list with an add action passes a `secondary` button with a `Plus` icon as the group's
  `action`, beside its `title`. When a heading would only repeat the page title, pass the button
  with no `title`, as Spaces does. Approvals, Vault and Memory keep their lists in a muted card
  (`rounded-xl bg-muted/50`) under the same header.
- A record opened from a muted-card list shows its fields in the same card, so it looks the same
  open as in the list.

### Card and Empty

`Card` is a `bg-card` block with `rounded-xl`. `Empty` is the shared empty state. Its `icon`
media variant sits on `bg-muted`.

### Bot identity

Bots carry the only hue in app chrome, from `botColors`. Use the avatar components in
`packages/ui-web/src` (`bot-avatar`, `group-avatar`, `logo-avatar`, `notification-avatar`).
Never tint other UI with a bot colour.
