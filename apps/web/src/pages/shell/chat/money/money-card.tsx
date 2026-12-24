import { Trans, useLingui } from "@lingui/react/macro";
import type { MoneyBlock, MoneyCategoryIcon } from "@rakazo/contracts";
import type { MoneyCategoryRow, MoneyRow } from "@rakazo/core";
import { moneyBalances, moneySpending, moneyTransactionRows } from "@rakazo/core";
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
  HeartPulse,
  House,
  Plane,
  ShoppingBag,
  Tag,
  UserRound,
  Utensils,
} from "lucide-react";
import type { ReactNode } from "react";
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
  personal: UserRound,
  health: HeartPulse,
  other: Tag,
};

const partColor = (part: number) => chartStyle.series[part] ?? "var(--muted-foreground)";
const faded = (active: number | null, part: number) =>
  cn("transition-opacity", active !== null && active !== part && "opacity-30");

/** A spending, balances or transactions card, with everything it holds behind Show more. */
export function MoneyCard({ block }: { block: MoneyBlock }) {
  const { i18n } = useLingui();
  const [open, setOpen] = useState(false);
  const { card, currency } = block;
  const more = (
    <Button
      variant="secondary"
      size="sm"
      className="ms-auto shrink-0"
      onClick={() => setOpen(true)}
    >
      <Trans>Show more</Trans>
    </Button>
  );
  if (card.type === "spending")
    return (
      <SpendingCard card={card} currency={currency} more={more} open={open} setOpen={setOpen} />
    );
  const { total, rows } =
    card.type === "balances"
      ? moneyBalances(card.accounts, currency, i18n.locale)
      : {
          total: undefined,
          rows: moneyTransactionRows(card.transactions, currency, i18n.locale),
        };
  const title = card.type === "balances" ? <Trans>Balances</Trans> : <Trans>Transactions</Trans>;
  const subtitle = card.type === "transactions" ? card.subtitle : undefined;
  return (
    <>
      <BuiCard data-testid="money-card" className="w-[440px] max-w-full p-5">
        <div className="text-body-lg font-medium">{title}</div>
        {total && <div className="text-heading1 tabular-nums">{total}</div>}
        {subtitle && (
          <div className="text-body-sm text-muted-foreground" dir="auto">
            {subtitle}
          </div>
        )}
        <MoneyRows rows={rows.slice(0, CARD_ROWS)} className="my-3" />
        <div className="flex">{more}</div>
      </BuiCard>
      <MoneyDialog open={open} setOpen={setOpen} title={title} subtitle={subtitle}>
        {total && <div className="mb-3 text-heading1 tabular-nums">{total}</div>}
        <MoneyRows rows={rows} />
      </MoneyDialog>
    </>
  );
}

function SpendingCard({
  card,
  currency,
  more,
  open,
  setOpen,
}: {
  card: Extract<MoneyBlock["card"], { type: "spending" }>;
  currency: string;
  more: ReactNode;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const { i18n, t } = useLingui();
  const [back, setBack] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  const newest = moneySpending(card, currency, i18n.locale);
  const shown = moneySpending(card, currency, i18n.locale, back);
  const step = (by: number) => {
    setActive(null);
    setBack(back + by);
  };
  return (
    <>
      <BuiCard data-testid="money-card" className="w-[440px] max-w-full p-5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="text-body-lg font-medium">
              <Trans>Spending</Trans>
            </div>
            <div className="text-heading1 tabular-nums">{newest.total}</div>
            <div className="text-body-sm text-muted-foreground">{newest.label}</div>
          </div>
          <Ring parts={newest.ring} active={active} className="size-22 shrink-0" />
        </div>
        <CategoryRows
          rows={newest.cardRows}
          active={active}
          onActive={setActive}
          className="my-3"
        />
        <div className="flex items-center gap-3">
          <Pending amount={newest.pending} />
          {more}
        </div>
      </BuiCard>
      <MoneyDialog
        open={open}
        setOpen={(next) => {
          setActive(null);
          setBack(0);
          setOpen(next);
        }}
        title={<Trans>Spending</Trans>}
        subtitle={shown.range}
        className="w-[860px]"
      >
        <div className="grid gap-6 md:grid-cols-[3fr_2fr]">
          <div className="order-last min-w-0 md:order-first">
            <CategoryRows rows={shown.rows} active={active} onActive={setActive} percents />
            <Pending amount={shown.pending} />
          </div>
          <div className="min-w-0">
            <div className="flex h-8 items-center justify-between">
              {card.periods.length > 1 && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t`Earlier spending`}
                  disabled={!shown.hasEarlier}
                  onClick={() => step(1)}
                >
                  <ChevronLeftIcon className="rtl:rotate-180" aria-hidden="true" />
                </Button>
              )}
              <span className="flex-1 text-center text-body-lg font-medium" aria-live="polite">
                {shown.label}
              </span>
              {card.periods.length > 1 && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t`Later spending`}
                  disabled={!shown.hasLater}
                  onClick={() => step(-1)}
                >
                  <ChevronRightIcon className="rtl:rotate-180" aria-hidden="true" />
                </Button>
              )}
            </div>
            <div className="relative mx-auto mt-3 size-52">
              <Ring parts={shown.ring} active={active} className="size-full" />
              <div className="absolute inset-0 flex flex-col items-center justify-center">
                <div className="text-heading3 font-semibold tabular-nums">{shown.total}</div>
                {shown.change && (
                  <div className="text-label text-muted-foreground">
                    {t`${shown.change.percent} from ${shown.change.from}`}
                  </div>
                )}
              </div>
            </div>
            {shown.largest.length > 0 && (
              <div className="mt-6">
                <div className="text-body-lg font-medium">
                  <Trans>Largest transactions</Trans>
                </div>
                <MoneyRows rows={shown.largest} />
              </div>
            )}
          </div>
        </div>
      </MoneyDialog>
    </>
  );
}

function MoneyDialog({
  open,
  setOpen,
  title,
  subtitle,
  className,
  children,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  title: ReactNode;
  subtitle?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent size="md" className={className}>
        <DialogHeader className="gap-0 p-6 pb-4">
          <DialogTitle>{title}</DialogTitle>
          {subtitle && <DialogDescription dir="auto">{subtitle}</DialogDescription>}
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto px-6 pb-6">{children}</div>
      </DialogContent>
    </Dialog>
  );
}

/** Hidden from screen readers: the rows beside it say the same. */
function Ring({
  parts,
  active,
  className,
}: {
  parts: ReturnType<typeof moneySpending>["ring"];
  active: number | null;
  className: string;
}) {
  // This radius makes the ring 100 units around, the unit of its parts.
  const circle = { cx: 21, cy: 21, r: 15.9155, fill: "none", strokeWidth: 5 };
  return (
    <svg viewBox="2 2 38 38" className={cn("-rotate-90", className)} aria-hidden="true">
      {parts.length === 0 && <circle {...circle} className="stroke-muted" />}
      {parts.map(({ part, start, length }) => (
        <circle
          key={part}
          {...circle}
          stroke={partColor(part)}
          strokeDasharray={`${parts.length > 1 ? Math.max(length - 0.8, 0.2) : length} 100`}
          strokeDashoffset={-start}
          className={faded(active, part)}
        />
      ))}
    </svg>
  );
}

function CategoryRows({
  rows,
  active,
  onActive,
  percents = false,
  className,
}: {
  rows: readonly MoneyCategoryRow[];
  active: number | null;
  onActive: (part: number | null) => void;
  percents?: boolean;
  className?: string;
}) {
  const { t } = useLingui();
  return (
    <ul className={cn("list-none divide-y divide-border", className)}>
      {rows.map(({ name, icon, amount, percent, part }, index) => {
        const Icon = ICONS[icon];
        return (
          <li
            key={index}
            onPointerEnter={(event) => event.pointerType === "mouse" && onActive(part)}
            onPointerLeave={() => onActive(null)}
            className={cn("flex items-center gap-3 py-2.5 text-body-lg", faded(active, part))}
          >
            <Icon
              className="size-4.5 shrink-0"
              style={{ color: partColor(part) }}
              aria-hidden="true"
            />
            <span className="min-w-0 truncate" dir="auto" title={name}>
              {name ?? t`Other`}
            </span>
            {percents && percent && (
              <span className="text-body-sm text-muted-foreground">{percent}</span>
            )}
            <span className="ms-auto shrink-0 tabular-nums">{amount}</span>
          </li>
        );
      })}
    </ul>
  );
}

function MoneyRows({ rows, className }: { rows: readonly MoneyRow[]; className?: string }) {
  return (
    <ul className={cn("list-none divide-y divide-border", className)}>
      {rows.map(({ name, detail, amount }, index) => (
        <li key={index} className="flex items-center gap-3 py-2.5">
          <span
            className="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-body-lg text-muted-foreground"
            aria-hidden="true"
          >
            {Array.from(name)[0]?.toUpperCase()}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-body-lg" dir="auto" title={name}>
              {name}
            </span>
            {detail && (
              <span className="block truncate text-body-sm text-muted-foreground" dir="auto">
                {detail}
              </span>
            )}
          </span>
          <span className="shrink-0 text-body-lg tabular-nums">{amount}</span>
        </li>
      ))}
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
