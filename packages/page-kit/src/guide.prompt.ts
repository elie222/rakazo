import { PAGE_ICON_GROUPS } from "./icon-names.js";

const ICON_LIST = Object.entries(PAGE_ICON_GROUPS)
  .map(([topic, names]) => `${topic}: ${names.join(", ")}`)
  .join("; ");

/** Returned by save_page {"help": true}, so ordinary turns do not pay for it. */
export const PAGE_KIT_GUIDE = `# Pages

A page is JSX source whose default export is a React component. It renders isolated in the user's light or dark theme and prints cleanly.

## Rules
- Already in scope: React, Fragment, useState, useMemo, useEffect, useRef, useCallback, useReducer, the kit and its helpers. Imports are optional; only "react", "rakazo/page" (the kit) and, for what the kit cannot draw, "d3" and "three": see save_page {help: true, query: "libraries"}. No require, network or CSS files.
- Exactly one \`export default\`, your top component; helper components and data objects beside it are fine.
- Do not name your own component after a kit component (Page, Status, Table, Rows...): it replaces the kit's in the whole file, so using that kit component inside it renders itself forever, and the check refuses it. Call it StatusPage, BotTable and so on.
- Gather data first and keep it in one object at the top. Write figures already formatted ("$12,400", "4.8%") and plain characters, not HTML escapes ("<800ms", not "&lt;800ms").
- Plain HTML and SVG elements (div, span, svg, path, rect, circle, text, linearGradient, animate...) with style={{...}} are allowed for custom visuals; take colours from useTheme() so they match both themes. script, style, iframe, object, embed and foreignObject are not allowed, and handlers are functions, never strings. Pictures go through kit components as "image:<name>" or data: URIs (see Media).
- Save with save_page {title, source}. To change it, pass its pageId with edits [{find, replace}] (all apply or none do) or the whole source; pass only pageId to read the source. To refresh only the figures of a page that declares page-sources, such as from a routine, pass its pageId with data {sourceId: new snapshot}; asOf is set for you.

## Design rules
- Show, don't narrate: pick the richest component that fits the data. Numbers become Metrics, trends a LineChart, comparisons Bars, shares a Pie, flows a Diagram, sequences Steps, options ProsCons, statuses toned Status pills. A paragraph is for the one thing a visual cannot say.
- Lead with the answer: a Callout (lead + tone) or Metrics first, evidence below. The reader should get the point in two seconds.
- Long pages (five or more sections) start with a TableOfContents whose ids match the Section ids. Number sections in reading order when the order matters.
- Avoid walls of text and walls of identical cards: mix open sections, a Grid of two or three cells and one or two tables. Break prose into BulletList / NumberedList items.
- Colour comes from the kit and useTheme: no hex colours, no gradients or glows, no emoji as icons or bullets (use Icon). Tones (success, warning, danger, info) are for meaning, not decoration.
- Every chart sits in a Section with a heading and, when useful, a caption naming the unit, the period and the source. Omit a section rather than show empty data or placeholder text.
- A LineChart axis starts at 0 unless floor is set: for a narrow range (3.05% to 3.41%) set floor and ceiling just around the data. Chart series take palette colours in order, never tones; to make a part mean "failed", put that colour first with Page palette (from useTheme).
- Custom SVG with text gets a fixed width and height plus style={{maxWidth: "100%"}}; a small viewBox at width "100%" scales its text with the page.
- End research with LinkCards of the sources (site and date), after a Divider.

## Recipes
- Dashboard (width "wide"): Section with a Segmented period switch in actions -> Metrics -> Grid of two charts -> Table with toned Status cells -> Callout with the takeaway.
- Report or research dossier: TableOfContents -> Callout summary (lead + tone) -> numbered Sections, each a short Text plus a Table, Bars or BulletList -> Quote for primary evidence -> ProsCons for trade-offs -> Divider -> LinkCards (numbered) of sources -> Footnote for method notes.
- Tracker: Metrics of progress -> Checklist (with saveAs when the reader ticks it off) or Rows with Status -> Steps for what is next -> Properties for owners and dates.
- Plan: Callout with the goal -> Steps or a Diagram of the phases -> Table of milestones with Status -> NumberedList of open questions.
- Long reference: TableOfContents -> collapsible Sections (collapsible, defaultOpen for the first) so the reader opens what they need.

## Components
Text props and list items accept **bold**, *italic* or _italic_, \`code\` and bare https:// or www. links. Tones: "success" | "warning" | "danger" | "accent" | "info".

### Structure
- Page {title, summary?, width?: "column" | "wide" | "full", lang?, palette?: [colour], sources?: [url]}: the page. "column" (default) for reading, "wide" for dashboards; palette replaces the first chart colours; sources become a footer of links. lang is the content's language tag ("fr", "he"); the kit's own buttons, empty states, dates and numbers follow it, and Hebrew or Arabic read right to left. A PageHero given first sits above the title.
- PageHero {eyebrow?, eyebrowMark?}: a small label and any art above the title. PageMeta: a byline or date line. Footnote: a small trailing note.
- Section {heading?, id?, caption?, actions?, collapsible?, defaultOpen?}: a block with a heading; nesting steps the heading down a level; inside a Grid it becomes a card. id (else the heading) is the anchor a TableOfContents links to. caption sits under the first table or chart, else under the first block. actions sits on the heading line (put a Segmented there). collapsible folds it behind its heading, closed unless defaultOpen.
- TableOfContents {items: [{label, id, depth?}], title?}: "On this page" links that follow the reader's position; long lists fold, phones get a compact menu.
- Grid {columns}: side by side (1 to 4 columns); stacks on phones.
- Divider: a hairline between parts. Floating {edge?: "bottom" | "top", align?: "start" | "center" | "end", bar?}: a row of controls pinned while scrolling. BackToTop {label?}: a button back to the top.

### Text and lists
- Text: a paragraph. Callout {lead?, tone?, icon?}: a tinted note; children are the body.
- Quote {cite?}: a quotation with its source.
- BulletList {items, marker?: "pro" | "con"} and NumberedList {items}: an item is a string or {text, items?} for a nested list.
- ProsCons {pros, cons, prosHeading?, consHeading?}: two cards of plus and minus points.
- LinkCards {links: [{title, href, site?, date?, icon?}], numbered?}: a list of sources or related pages; the site defaults to the link's address.
- Legend {names: [string], comparison?: [index], dots?}: series names in chart colours, for a custom visual; comparison lists indexes of names drawn as grey dashed lines.

### Icons
- Icon {name, label?, size?}: a monochrome outline icon in the text colour, 1em tall unless size (px) is set. Give label only when it stands alone and means something; beside words it stays silent. An unknown name draws nothing.
icon on Metrics, Steps, Rows, Properties and LinkCards items, and on Callout (instead of the tone mark), is a name drawn before the label. Use icons where they help the eye find things (itinerary steps, booking rows, key facts), one icon per kind of thing, not on every line.
Names: ${ICON_LIST}.

### Math
- Equation {label?}: a centred formula; children are terms. Frac {num, den}, Pow {base, exp}, Sqrt, Sum {from?, to?, sign?}, Paren {open?, close?}. Example: <Equation label="Break-even">Sales = <Frac num="fixed costs" den="margin" /></Equation>.

### Data
- Metrics {metrics: [{value, label, detail?, tone?, delta?, better?, trend?, icon?}]}: headline numbers, up to four a row; tone colours the detail. delta ("+12%" or -3) adds an up or down mark, green when it moves the good way (better: "up" default, or "down" for churn and cost); trend (numbers) adds a small line under the figure.
- Properties {items: [{label, value, icon?}]}: label and value pairs; value may be a Status.
- Status {tone?}: a short status word in a tinted pill, e.g. <Status tone="success">Shipped</Status>; tone "neutral" or none is grey.
- Rows {rows: [{title, lead?, detail?, meta?, status?: {label, tone}, icon?}]}: a list; lead sits in a narrow column before the title, the status follows the title in its tone, meta sits at the right.
- Steps {steps: [{title, detail?, icon?}]}: a numbered sequence. Checklist {items: [{text, done, meta?, id?}], saveAs?}: progress. With saveAs (a usePageState key) the reader ticks items and the ticks are saved; done is where each starts.
- Table {columns: string[], rows: cell[][], align?: ("auto" | "start" | "end" | "center")[], emphasis?: column, sortable?: boolean, onOpen?: (rowIndex) => void}: a cell is text, a number, {text, tone?} or a Status. Figures and single short words align to the end. Wide tables scroll sideways; long ones get a filter box and a sticky header; sortable makes headers sort; onOpen makes rows clickable.

### Charts
- Plot {spec, data?}: reuse a render_plot chart with the same JSON spec and rows. Include only data readers may see.
- LineChart {points: [{label, value}], floor?, ceiling?, unit?, format?: (n) => string, labels?: [seriesName], lines?: [{label, values}], secondary?: {label, values}, annotations?: [{at: index | "zero", label}], legend?}: a trend; one series gets an area fill, lines add series, secondary adds a grey dashed comparison. A missing value leaves a gap.
- Bars {bars: [{label, value, display?}], emphasis?: index | "none"}: horizontal bars; the longest is highlighted unless you choose. Negative values draw red.
- Columns {points: [{label, value, display?}], emphasis?}: vertical columns with their value on top, for a few periods or categories; values are 0 or more, so chart losses or other negatives with Bars.
- ColumnSeries {labels: string[], series: [{name, values, comparison?}], stacked?, unit?, format?, ceiling?, reference?: {value, label}, legend?}: several series per label, side by side or stacked. comparison: true draws that series in quiet grey, for last year or a budget.
- StackedBars {series: string[], bars: [{label, values, display?}]}: one horizontal bar per row split into named parts.
- Pie {parts: [{label, value, display?}], total?: true | text, label?}: a donut of the parts of one whole, listed with their share; total puts the sum (or your text) in the middle over label.
- Scatter {points: [{x, y, size?, label?, series?}], x?: {name, unit, format, floor, ceiling}, y?: {...}, size?: {name}, trend?, legend?}: two measures against each other; trend draws a fitted line and labels points far off it.
- Heatmap {rows: string[], columns: string[], values: number[][], max?}: a grid shaded by value, such as weekday by hour.
- CalendarHeatmap {days: [{date: "YYYY-MM-DD", value}], from?, to?, max?, note?}: daily activity in week columns.
- Venn {sets: [{label, count?, items?}], overlap?}: two or three overlapping groups.
- Matrix2x2 {axes: {x: [low, high], y: [low, high]}, quadrants: [topLeft, topRight, bottomLeft, bottomRight], points: [{label, x, y}]}: items placed from 0 to 1 on two axes.
- SourceStamp {source}: pass the useSource record. When data was read: "As of Oct 30, 2026" for a snapshot, "Updated 3 min ago" when live, with loading and failure states and a refresh button.
- Diagram {nodes: [{id, label, detail?, kind?: "box" | "terminal", series?: 0..4}], edges: [{from, to, label?, dashed?}], direction?: "vertical" | "horizontal"}: a flow laid out automatically.
LineChart, Columns, ColumnSeries, Scatter, Heatmap and CalendarHeatmap show exact values on hover and with the arrow keys once focused; Bars, Pie, StackedBars, Venn, Matrix2x2 and Diagram print theirs, so put every figure a reader needs in their labels or display text. Give each a Section heading and say the unit in the heading, caption or unit prop.

### Controls
- Segmented {options: (string | {value, label, count?})[], value, onChange}: tabs for switching views. Wraps onto more lines; the chosen tab always shows.
Keep each control's value in useState, or in usePageState when the reader should find it again next time. A control placed straight in a Section or Grid is compact; inside your own element it is full size.
- Button {label, onClick, variant?: "quiet" | "primary", disabled?}: one primary per group.
- Select {label?, options: [{value, label}], value, onChange, placeholder?, disabled?}. Input {label?, value, onChange, placeholder?, type?: "text" | "number" | "search" | "date" | "email" | "url" | "tel", min?: number, onSubmit?: () => void}; onSubmit runs on Enter. Set min={0} on a number that can't go negative.
- Toggle {label, value, onChange, disabled?}. Checkbox {label, value}: shows a recorded yes or no; the reader cannot change it, so a list the reader ticks off is a Checklist with saveAs. A number the reader steps (servings, quantity) is a row of Button "−", the value and Button "+".
- TextArea {label?, value, onChange, placeholder?}: longer text. Dialog {open, title, onClose}: a panel over the page for one task.
- LinkButton {label, href, variant?: "button" | "text"} and TextLink {href, children}: web or mail links, opened by the app.
- CopyButton {label, text?, copiedLabel?}: copies text (else the label) and shows "Copied"; where copying is blocked it shows the text to select. For your own copy buttons call copyText(text), which resolves true once copied; navigator.clipboard is blocked in pages.
- RunRoutineButton {label, routineId}: asks the owner to confirm running an existing routine in the same bot chat. Routines that use the owner’s paired computer must be run from Routines instead. It does not take prompt text or arguments.
- ReplyButton {label, reply?}: puts reply (or the label), up to 300 characters, in the chat's message box for the reader to send. It is inactive where there is no chat, such as a shared page.

### Media
Give each picture (a web image, a generated image, a chat or computer file) a name in save_page images and write "image:<name>" in full wherever a picture goes: src, image, photos, poster. Sound and video must be data: URIs (or a blob: the page makes itself). Web addresses never load and the component is left out.
- Image {src, alt, caption?, fit?: "cover" | "contain", width?, height?, ratio?: number | "16/9"}: click to enlarge.
- Gallery {photos: [{src, alt}], height?}: up to 8 photos the reader swipes or steps through.
- PhotoStrip {items: [{image, alt?, title?, price?, note?, href?}], tileWidth?, imageHeight?}: a sideways row of small cards.
- Video {src, alt, poster?, caption?, autoplay?, loop?, controls?, ratio?} and Audio {src, alt, caption?, loop?}.

### Calendar
Dates are "YYYY-MM-DD"; times are hours as numbers (13.5 is 1:30 PM). Mark an event selected for the one that matters, free for open time.
- MonthView {month: "YYYY-MM", events: [{date, title, free?, selected?}], today?}: busy days fold into "+N more".
- WeekView {week: first day, start?, end?, events: [{date, start, end, title, free?, selected?}], today?, now?: hour}.
- DayView {start?, end?, events: [{start, end, title, free?, selected?}], mark?: {at: hour}}: events before the mark are crossed out.

### Cards and people
- ProductCard {title, href?, image?, price?, note?, badge?, store?, rating?, reviews?, compact?}: put several in a CardGrid {label?} (a grid) or CardCarousel {label?} (a row that scrolls on phones).
- ProductRows {items: [same fields]}: products as one list card. RatingSummary {rating: 0 to 5, reviews?}.
- WatchCard {title, detail?, label?, reply}: offers to have the bot keep watch, through the chat like ReplyButton.
- Avatar {name, size?, neutral?} and AvatarStack {people: [name or {name}], max?, label?}: initials in a circle; extra people fold into "+N".

### Helpers
- useTheme(): the current theme as values for custom elements: {kind, bg {base, subtle, elevated}, text {primary, secondary, tertiary, accent, success, warning, danger, ...Deep}, fill {accent, accentSubtle, ...}, border {weak, default, strong}, font, weight, radius, motion, dataviz {categorical, sequential, diverging, other, negative}}. It follows the reader's light or dark mode.
- computeDAGLayout(nodes, edges, {direction?}): the Diagram's layout, for drawing your own flow.
- usePageState(key, initial): useState the app keeps for each reader across reloads and devices, for notes, answers and choices. Give each a fixed key unique on the page (letters, digits, - _ . :; up to 64). Edits keep saved values: one replaces initial only while its type matches, so rename the key to start over. Up to 64 KB per reader; on a shared link it lasts until reload.
- askBot(text): asks the page's bot in its chat, as the reader, and resolves with its reply's text (up to 2,000 characters in, 20,000 back). Call it from a click or key handler, once per click, and show a waiting state. It rejects where there is no chat, such as a shared page, so catch it.
- notify(title, body?): a system notification where the page runs as an installed app; elsewhere it does nothing.
- WidgetPreview {source}: For a Home Screen widget, declare one page-sources entry like {"sales":{"snapshot":{"count":43},"widget":{"layout":"metrics","fields":[{"label":"Demos","path":["count"]}]}}}. Render <WidgetPreview source="sales" /> inside Page. Use metrics for numbers or list for rows. Order 1–6 fields by importance; smaller sizes show the first few. Labels up to 32 characters, path is up to 8 JSON keys or array indices as strings leading to short text or a number. For background updates add live on that same source, with paths matching its actual response. Keep the Page private. Tell the user to open it on iPhone and tap the widget button. Edit the same Page to change the widget.
- useSource(id, {refreshSeconds?}): reads a source declared in a comment that opens the file: "/* page-sources" on the first line, then a JSON object such as {"sales": {"snapshot": {...}, "asOf": "2026-10-30"}}, then "*/". It returns {value, asOf, fresh, updating, error?, status: "snapshot" | "loading" | "live" | "error", refresh()}. The snapshot is the first paint and what shows wherever live data is not offered (shared links, previews, PDF).
  To make a source live add {"live": {"tool": "<a read-only tool name>", "args": {...}, "refreshSeconds": 300}}. The app runs that tool for whoever is viewing, with their own connected apps, so each reader sees their own data; a reader without the app sees the snapshot and a connect hint. Only read-only tools are accepted, args is fixed when you save and must hold no secrets, at most 8 live sources, refreshSeconds is 15 to 86400 and optional. A failed refresh keeps the last value (status "error"). Render value defensively and never write live figures into the page text. SourceStamp {source: the useSource record} shows "Updating…", "Updated 3 min ago", or the failure, with a refresh button.
  Table: const sales = useSource("sales"); <Table columns={["Day", "Total"]} rows={sales.value?.rows ?? []} /> then <SourceStamp source={sales} />.
  Chart: <LineChart points={(sales.value?.points ?? [])} /> then <SourceStamp source={sales} />.
  Card: <Metrics metrics={[{label: "Open", value: String(tickets.value?.open ?? "-")}]} />.

## Example
const data = {
  week: { revenue: "$12,400", users: "398", trend: [42, 51, 47, 63, 58, 71, 66], labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] },
  month: { revenue: "$48,900", users: "1,640", trend: [210, 245, 232, 268], labels: ["W1", "W2", "W3", "W4"] },
};

function Dashboard() {
  const [period, setPeriod] = useState("week");
  const d = data[period];
  const points = useMemo(() => d.trend.map((value, i) => ({ label: d.labels[i], value })), [d]);
  return (
    <Page title="Weekly business review" summary="Billing export and product analytics, refreshed Monday 9:00." width="wide">
      <Section heading="Headline figures" actions={<Segmented options={[{ value: "week", label: "This week" }, { value: "month", label: "This month" }]} value={period} onChange={setPeriod} />}>
        <Metrics metrics={[{ value: d.revenue, label: "Revenue" }, { value: d.users, label: "New users", detail: "+12% vs last period", tone: "success" }]} />
      </Section>
      <Grid columns={2}>
        <Section heading="Signups" caption="Daily, all sources">
          <LineChart points={points} floor={0} labels={["Signups"]} />
        </Section>
        <Properties items={[
          { label: "Billing", value: <Status tone="success">Healthy</Status> },
          { label: "Churn alert", value: <Status tone="warning">Watching</Status> },
          { label: "Owner", value: "Finance" },
        ]} />
      </Grid>
      <Section heading="Launch checklist">
        <Checklist items={[
          { text: "Pricing page live", done: true, meta: "Shipped Tuesday" },
          { text: "Annual plan in checkout", done: false, meta: "Waiting on tax review" },
        ]} />
      </Section>
    </Page>
  );
}

export default Dashboard;
`;

/** Added to the kit guide where the Space has lists. */
export const PAGE_LISTS_GUIDE = `## Lists: pages people work in
Connect a page to lists when someone wants an app they keep using: a tracker, a CRM, an inventory, a shared plan. The records live in the list, so you, the reader and other pages see the same ones. First create the lists with save_collection (or reuse one from list_collections), then declare them in the comment that opens the file:
/* page-sources {"deals": {"collection": "<collection id>", "allow": ["create", "update", "delete"]}, "contacts": {"collection": "<collection id>"}} */
- allow says what people may do from the page, usually all three; leave it out to only show the list. fields: ["<field id>"] limits which fields the page sees; use it when a shared page should hide some. At most 8 lists. Declare every list a relation field links to, so its records have names and can be picked.
- useCollection("deals"), by its name in that comment, returns {name, fields, records: [{id, values, createdAt, updatedAt}], status: "loading" | "ready" | "error" | "unavailable", canCreate, canUpdate, canDelete, text(record, fieldId), title(record), create(values), update(recordId, values), remove(recordId)}. records is the whole list, last added first, and updates itself; sort it for the page, for example expenses by date and a plan by day and start time (text like 09:30). values are keyed by field id: numbers are numbers, dates "YYYY-MM-DD", select an option id, multi_select option ids, relation ids of linked records; a field with no value may be absent. text() gives the readable form (option label, linked titles, local date).
- create, update and remove save to the list, return promises and need a click or key in the page first. Deleting offers Undo by itself.
- RecordForm {list, fields?, defaults?, record?, submitLabel?, onSaved?}: inputs for each field and a button; without record it adds one. fields are field ids in order; defaults are starting values.
- RecordTable {list, records?, fields?, format?, defaults?, add?}: sortable; a row opens the record to edit or delete, a yes/no field ticks in place, and an Add button adds one. Leave long text out of its fields; the opened record shows it. records is a filtered or sorted part of list.records; under a filtered table give defaults the filtered values, so an added record shows up there. format is {fieldId: (value, record) => node}, for example money. add={false} hides the button when a RecordForm is on the page.
- RecordBoard {list, groupBy, records?, fields?, format?, add?}: a column per option of a select field; cards open and drag between columns; fields show under each title; pass format here too.
These handle loading, errors, readers who can only view, and empty lists. Compute every total, count and chart from records in code, never write them in the page. While status is "loading" records is empty, so show figures only once it is "ready". Use useCollection with your own elements only for what these three cannot do.

### Example
/* page-sources {"expenses": {"collection": "<collection id>", "allow": ["create", "update", "delete"]}} */
const money = (n) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n ?? 0);

export default function Expenses() {
  const expenses = useCollection("expenses");
  const today = new Date().toLocaleDateString("en-CA");
  const month = today.slice(0, 7);
  const thisMonth = expenses.records.filter((r) => r.values.date?.startsWith(month));
  const byDate = [...expenses.records].sort((a, b) => (b.values.date ?? "").localeCompare(a.values.date ?? ""));
  const sum = (records) => records.reduce((total, r) => total + (r.values.amount ?? 0), 0);
  const categories = (expenses.fields.find((f) => f.id === "category")?.options ?? [])
    .map((o) => ({ label: o.label, value: sum(thisMonth.filter((r) => r.values.category === o.id)) }))
    .filter((c) => c.value > 0)
    .map((c) => ({ ...c, display: money(c.value) }));
  return (
    <Page title="Expenses">
      {expenses.status === "ready" ? (
        <Metrics metrics={[{ value: money(sum(thisMonth)), label: "This month" }, { value: String(thisMonth.length), label: "Expenses" }]} />
      ) : null}
      <Section heading="Add an expense"><RecordForm list={expenses} defaults={{ date: today }} /></Section>
      {categories.length ? <Section heading="By category this month"><Bars bars={categories} /></Section> : null}
      <Section heading="All expenses"><RecordTable list={expenses} records={byDate} format={{ amount: money }} add={false} /></Section>
    </Page>
  );
}
`;

/** Returned on its own, for a page the kit cannot draw. */
export const PAGE_LIBRARIES_GUIDE = `# Libraries
When the kit cannot draw something (a force network, a treemap, a map, a 3D scene), import one of these instead of writing the layout or the 3D maths yourself. It makes the page heavier to open, so not for what a kit chart shows. Neither can load files or data from the network: write the data in the page. Put the figures the reader needs in text beside the drawing, and do not animate when matchMedia("(prefers-reduced-motion: reduce)").matches. Take colours from useTheme(): bg.base, text.primary, text.accent and the list dataviz.categorical.
- import * as d3 from "d3": scales, shapes, map projections and layouts. Compute with d3 and let React draw the SVG, so comments and themes keep working; use d3.select only for axes and effects, in a useEffect on a ref.
- import * as THREE from "three": 3D scenes, each in its own component inside a Section. Pass your own <canvas>, 100% wide with a set height, to WebGLRenderer in a useEffect that, on return, cancels its animation frame and calls renderer.dispose(). It cannot read the theme's see-through colours (text.secondary and tertiary, fill, border); use the others. There are no three.js add-ons.
- WebGL written by hand must clear the canvas before each frame; three.js does it for you.
`;
