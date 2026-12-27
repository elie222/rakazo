import { Trans, useLingui } from "@lingui/react/macro";
import type { DrawnMessage } from "@rakazo/chat-ui/use-drawn";
import { useDrawn } from "@rakazo/chat-ui/use-drawn";
import type { MoneyBlock, MoneyCategoryIcon, MoneySpending } from "@rakazo/contracts";
import type { MoneyCategoryRow, MoneyRow } from "@rakazo/core";
import { moneyList, moneySpending } from "@rakazo/core";
import { chartStyle } from "@rakazo/ui-tokens";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@rakazo/ui-web";
import { cn } from "@rakazo/ui-web/lib/utils";
import type { LucideIcon } from "lucide-react";
import {
  Car,
  ChevronLeftIcon,
  ChevronRightIcon,
  Clapperboard,
  Cross,
  Heart,
  House,
  Plane,
  ShoppingBag,
  Tag,
  Utensils,
} from "lucide-react";
import { useState } from "react";
import { BuiCard } from "../../../../components/ai/primitives";

const CARD_ROWS = 5;

const ICONS: Record<MoneyCategoryIcon, LucideIcon> = {
  home: House,
  food: Utensils,
  shopping: ShoppingBag,
  entertainment: Clapperboard,
  transport: Car,
  travel: Plane,
  personal: Heart,
  health: Cross,
  other: Tag,
};

// The fifth chart colour is red, which would read as a warning on the smaller categories.
const PART_COLORS = chartStyle.series.slice(0, 4);
const partColor = (name: string | undefined, part: number) =>
  (name && PART_COLORS[part]) || "var(--muted-foreground)";
const FADES = "transition-opacity data-faded:opacity-30";
const standsStill = () => !window.matchMedia?.("(prefers-reduced-motion: no-preference)").matches;
const faded = (active: number | null, index: number) =>
  (active !== null && active !== index) || undefined;

/** A long total shrinks to stay inside the card or its ring. */
const fitted = (total: string, room: number) => ({
  fontSize: `min(1em, ${room / total.length}px)`,
});

type Spending = ReturnType<typeof moneySpending>;

/** A spending, balances or transactions card, with everything it holds behind Show more. */
export function MoneyCard({
  message,
  block: { card, currency },
}: {
  /** Set in the chat, where a new card draws itself. */
  message?: DrawnMessage;
  block: MoneyBlock;
}) {
  const { i18n, t } = useLingui();
  const [open, setOpen] = useState(false);
  const title =
    card.type === "spending"
      ? t`Spending`
      : card.type === "balances"
        ? t`Balances`
        : t`Transactions`;
  const subtitle = card.type === "balances" ? undefined : card.subtitle;
  const newest = card.type === "spending" ? moneySpending(card, currency, i18n.locale) : undefined;
  const list = card.type === "spending" ? undefined : moneyList(card, currency, i18n.locale);
  const total = list?.total && (
    <div className="text-heading1">
      <div className="tabular-nums" style={fitted(list.total, 480)}>
        {list.total}
      </div>
    </div>
  );
  const hasMore = !list || list.rows.length > CARD_ROWS;
  return (
    <>
      <BuiCard data-testid="money-card" className="w-[440px] max-w-full p-5">
        <div className="text-body-lg font-medium">{title}</div>
        {subtitle && <div className="text-body-sm text-muted-foreground">{subtitle}</div>}
        {total}
        {newest && <SpendingSummary message={message} shown={newest} />}
        {list && <Rows className="mt-2" rows={list.rows.slice(0, CARD_ROWS)} />}
        {hasMore && (
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
            <Pending amount={newest?.pending} />
            <Button variant="secondary" size="sm" className="ms-auto" onClick={() => setOpen(true)}>
              <Trans>Show more</Trans>
            </Button>
          </div>
        )}
      </BuiCard>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="md" className={card.type === "spending" ? "w-[860px]" : undefined}>
          <DialogHeader className="gap-0 p-6 pb-4">
            <DialogTitle>{title}</DialogTitle>
            {subtitle && <DialogDescription>{subtitle}</DialogDescription>}
          </DialogHeader>
          <div className="min-h-0 overflow-y-auto px-6 pb-6">
            {total}
            {card.type === "spending" && <SpendingDetails card={card} currency={currency} />}
            {list && <Rows className="mt-2" rows={list.rows} />}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

function SpendingSummary({ message, shown }: { message?: DrawnMessage; shown: Spending }) {
  const [active, setActive] = useState<number | null>(null);
  const drawn = useDrawn(0, standsStill(), message);
  const { label, cardRows } = shown;
  return (
    <>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-7">
        <div className="min-w-0">
          <div className="text-heading1">
            <div className="tabular-nums" style={fitted(shown.total, 480)}>
              <Total shown={shown} drawn={drawn} />
            </div>
          </div>
          <div className="text-body-sm text-muted-foreground">{label}</div>
        </div>
        <Ring rows={cardRows} drawn={drawn} active={active} className="-mt-5 size-22 shrink-0" />
      </div>
      <Rows rows={cardRows} active={active} onActive={setActive} />
    </>
  );
}

function SpendingDetails({ card, currency }: { card: MoneySpending; currency: string }) {
  const { i18n, t } = useLingui();
  const [back, setBack] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  const shown = moneySpending(card, currency, i18n.locale, back);
  const drawn = useDrawn(back, standsStill());
  const last = card.periods.length - 1;
  const arrow = (label: string, Icon: LucideIcon, enabled: boolean, by: number) =>
    last > 0 && (
      <Button
        variant="ghost"
        size="icon"
        className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
        aria-label={label}
        disabled={!enabled}
        focusableWhenDisabled
        onClick={() => {
          setBack(back + by);
          setActive(null);
        }}
      >
        <Icon className="rtl:rotate-180" aria-hidden="true" />
      </Button>
    );
  return (
    <div className="grid gap-6 md:grid-cols-[3fr_2fr] md:grid-rows-[auto_1fr]">
      <div className="min-w-0 md:col-start-2">
        <div className="flex items-center justify-between">
          {arrow(t`Earlier spending`, ChevronLeftIcon, back < last, 1)}
          <div className="flex-1 text-center" aria-live="polite">
            <div className="text-body-lg font-medium">{shown.label}</div>
            {shown.range !== shown.label && (
              <div className="text-label text-muted-foreground">{shown.range}</div>
            )}
            {last > 0 && back === last && (
              <div className="text-label text-muted-foreground">
                <Trans>Earliest shown</Trans>
              </div>
            )}
          </div>
          {arrow(t`Later spending`, ChevronRightIcon, back > 0, -1)}
        </div>
        <div className="relative mx-auto mt-3 size-52">
          <Ring
            rows={shown.cardRows}
            drawn={drawn}
            active={active === null ? null : Math.min(active, PART_COLORS.length)}
            className="size-full"
          />
          <div className="absolute inset-0 flex flex-col items-center justify-center text-heading3">
            <div
              className="text-center font-semibold tabular-nums"
              style={fitted(shown.total, 240)}
            >
              <Total shown={shown} drawn={drawn} />
            </div>
            {shown.change && (
              <div className="max-w-36 text-center text-label text-muted-foreground">
                {t`${shown.change.percent} from ${shown.change.from}`}
              </div>
            )}
          </div>
        </div>
      </div>
      <div className="min-w-0 md:col-start-1 md:row-span-2 md:row-start-1">
        <div className="text-body-lg font-medium">
          <Trans>Categories</Trans>
        </div>
        <Rows className="my-2" rows={shown.rows} active={active} onActive={setActive} percents />
        <Pending amount={shown.pending} />
      </div>
      {shown.largest.length > 0 && (
        <div className="min-w-0 md:col-start-2">
          <div className="text-body-lg font-medium">
            <Trans>Largest transactions</Trans>
          </div>
          <div className="text-body-sm text-muted-foreground">{shown.label}</div>
          <Rows className="mt-2" rows={shown.largest} lines={false} />
        </div>
      )}
    </div>
  );
}

/** While it counts up, the final total keeps the place and is what a screen reader finds. */
function Total({ shown, drawn }: { shown: Spending; drawn: number }) {
  if (drawn === 1) return shown.total;
  return (
    <span className="relative inline-block">
      <span className="opacity-0">{shown.total}</span>
      <span className="absolute inset-0" aria-hidden="true">
        {shown.totalAt(drawn)}
      </span>
    </span>
  );
}

/** Hidden from screen readers: the rows beside it say the same. */
function Ring({
  rows,
  drawn,
  active,
  className,
}: {
  rows: readonly MoneyCategoryRow[];
  drawn: number;
  active: number | null;
  className: string;
}) {
  const parts = rows.filter(({ length }) => length > 0).length;
  // This radius makes the ring 100 units around, the unit of its parts.
  const circle = { cx: 21, cy: 21, r: 15.9155, fill: "none", strokeWidth: 5 };
  return (
    <svg viewBox="2 2 38 38" className={cn("-rotate-90", className)} aria-hidden="true">
      {parts === 0 && <circle {...circle} className="stroke-secondary" />}
      {rows.map(
        ({ name, start, length }, index) =>
          length > 0 &&
          drawn * 100 > start && (
            <circle
              key={index}
              {...circle}
              stroke={partColor(name, index)}
              strokeDasharray={`${Math.min(parts > 1 ? Math.max(length - 0.8, 0.2) : length, drawn * 100 - start)} 100`}
              strokeDashoffset={-start}
              data-faded={faded(active, index)}
              className={FADES}
            />
          ),
      )}
    </svg>
  );
}

function Rows({
  rows,
  active = null,
  onActive,
  percents = false,
  lines = true,
  className,
}: {
  rows: ReadonlyArray<Partial<MoneyCategoryRow & MoneyRow>>;
  active?: number | null;
  onActive?: (index: number | null) => void;
  percents?: boolean;
  lines?: boolean;
  className?: string;
}) {
  const { t } = useLingui();
  return (
    <ul className={cn("list-none", className)}>
      {rows.map(({ name, detail, icon, amount, percent }, index) => {
        const Icon = icon && ICONS[icon];
        return (
          <li
            key={index}
            onPointerEnter={(event) => event.pointerType === "mouse" && onActive?.(index)}
            onPointerLeave={() => onActive?.(null)}
            data-faded={faded(active, index)}
            className={cn(
              "relative flex items-center gap-3 py-2.5 text-body-lg",
              lines &&
                index > 0 &&
                "before:absolute before:end-0 before:top-0 before:h-px before:bg-border",
              lines && index > 0 && (Icon ? "before:start-0" : "before:start-12"),
              FADES,
            )}
          >
            {Icon ? (
              <Icon
                className="size-4.5 shrink-0"
                style={{ color: partColor(name, index) }}
                aria-hidden="true"
              />
            ) : (
              <span
                className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary text-muted-foreground"
                aria-hidden="true"
              >
                {Array.from(name ?? "")[0]?.toUpperCase()}
              </span>
            )}
            <span className="min-w-0 wrap-anywhere">
              <bdi>{name ?? t`Other`}</bdi>
              {detail && <span className="block text-body-sm text-muted-foreground">{detail}</span>}
            </span>
            {percents && percent && (
              <bdi className="text-body-sm text-muted-foreground">{percent}</bdi>
            )}
            <span className="ms-auto shrink-0 tabular-nums">{amount}</span>
          </li>
        );
      })}
    </ul>
  );
}

function Pending({ amount }: { amount: string | undefined }) {
  const { t } = useLingui();
  if (!amount) return null;
  return (
    <p className="text-body-sm text-muted-foreground">{t`${amount} pending, not in the total`}</p>
  );
}
