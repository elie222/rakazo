import { Trans, useLingui } from "@lingui/react/macro";
import type { AnalyticsChangelogAction, BotAvatarSet, Me } from "@rakazo/contracts";
import type {
  ProductChangelogAction,
  ProductChangelogColor,
  ProductChangelogEntry,
  ProductChangelogGraphic,
  ProductChangelogPreviewId,
} from "@rakazo/core";
import { PRODUCT_CHANGELOG, visibleProductChangelogEntries } from "@rakazo/core";
import { avatarPackSamples } from "@rakazo/core/illustrated-avatar";
import { bestEffort } from "@rakazo/logging/best-effort";
import {
  BotAvatar,
  Button,
  buttonVariants,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@rakazo/ui-web";
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Laptop,
  Mic,
  Terminal,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { desktopBridge } from "../../lib/platform/desktop";
import type { RpcClient } from "../../lib/query/rpc";
import type { SettingsSection } from "../../pages/shell/shell-overlay-url";

const SEMANTIC_TOKENS: Record<string, string> = {
  foreground: "var(--foreground)",
  muted: "var(--muted)",
  border: "var(--border)",
  background: "var(--background)",
  card: "var(--card)",
  none: "none",
};

const AVATAR_PREVIEW_SETS: readonly BotAvatarSet[] = ["organic", "graphic", "matte", "birds"];

function colorValue(token: ProductChangelogColor | undefined): string | undefined {
  if (!token) return undefined;
  return SEMANTIC_TOKENS[token] ?? token;
}

function renderSvgNode(node: ProductChangelogGraphic["nodes"][number], key: string): ReactNode {
  if (node.tag === "g") {
    return (
      <g key={key} transform={node.transform} opacity={node.opacity}>
        {node.children.map((child, index) => renderSvgNode(child, `${key}-${index}`))}
      </g>
    );
  }
  if (node.tag === "rect") {
    return (
      <rect
        key={key}
        x={node.x}
        y={node.y}
        width={node.width}
        height={node.height}
        rx={node.rx}
        fill={colorValue(node.fill)}
        stroke={colorValue(node.stroke)}
        strokeWidth={node.strokeWidth}
        opacity={node.opacity}
      />
    );
  }
  if (node.tag === "circle") {
    return (
      <circle
        key={key}
        cx={node.cx}
        cy={node.cy}
        r={node.r}
        fill={colorValue(node.fill)}
        stroke={colorValue(node.stroke)}
        strokeWidth={node.strokeWidth}
        opacity={node.opacity}
      />
    );
  }
  if (node.tag === "path") {
    return (
      <path
        key={key}
        d={node.d}
        fill={colorValue(node.fill)}
        stroke={colorValue(node.stroke)}
        strokeWidth={node.strokeWidth}
        strokeLinecap={node.strokeLinecap}
        strokeLinejoin={node.strokeLinejoin}
        opacity={node.opacity}
      />
    );
  }
  return (
    <line
      key={key}
      x1={node.x1}
      y1={node.y1}
      x2={node.x2}
      y2={node.y2}
      stroke={colorValue(node.stroke)}
      strokeWidth={node.strokeWidth}
      strokeLinecap={node.strokeLinecap}
      opacity={node.opacity}
    />
  );
}

function ChangelogGraphic({ graphic }: { graphic: ProductChangelogGraphic }) {
  return (
    <div
      aria-hidden="true"
      className="mt-2.5 overflow-hidden rounded-lg border border-border/60 bg-muted/40"
    >
      <svg
        viewBox={graphic.viewBox}
        preserveAspectRatio="xMidYMid slice"
        className="block h-[76px] w-full"
        role="presentation"
        focusable="false"
      >
        {graphic.gradients?.length ? (
          <defs>
            {graphic.gradients.map((gradient) =>
              gradient.kind === "radial" ? (
                <radialGradient
                  key={gradient.id}
                  id={gradient.id}
                  cx={gradient.cx}
                  cy={gradient.cy}
                  r={gradient.r}
                >
                  {gradient.stops.map((stop, index) => (
                    <stop
                      key={`${gradient.id}-${index}`}
                      offset={stop.offset}
                      stopColor={colorValue(stop.color)}
                      stopOpacity={stop.opacity}
                    />
                  ))}
                </radialGradient>
              ) : (
                <linearGradient
                  key={gradient.id}
                  id={gradient.id}
                  x1={gradient.x1}
                  y1={gradient.y1}
                  x2={gradient.x2}
                  y2={gradient.y2}
                >
                  {gradient.stops.map((stop, index) => (
                    <stop
                      key={`${gradient.id}-${index}`}
                      offset={stop.offset}
                      stopColor={colorValue(stop.color)}
                      stopOpacity={stop.opacity}
                    />
                  ))}
                </linearGradient>
              ),
            )}
          </defs>
        ) : null}
        {graphic.nodes.map((node, index) => renderSvgNode(node, `${node.tag}-${index}`))}
      </svg>
    </div>
  );
}

const VOICE_BAR_HEIGHTS = [10, 20, 14, 28, 18, 24, 12, 22, 16, 10] as const;

function ChangelogPreview({ id }: { id: ProductChangelogPreviewId }) {
  if (id === "bot-avatar-styles") {
    return (
      <div
        aria-hidden="true"
        className="mt-2.5 grid grid-cols-4 gap-1.5 rounded-lg border border-border/60 bg-muted/50 p-1.5"
      >
        {AVATAR_PREVIEW_SETS.map((set, idx) => {
          const sample = avatarPackSamples[idx % avatarPackSamples.length]!;
          const selected = set === "matte";
          return (
            <div
              key={set}
              className={
                selected
                  ? "flex items-center justify-center rounded-md bg-background py-1.5 ring-1 ring-foreground/20 shadow-xs dark:bg-input/50"
                  : "flex items-center justify-center rounded-md py-1.5 opacity-85"
              }
            >
              <BotAvatar
                size={32}
                color={sample.color}
                avatarSet={set}
                identity={sample.identity}
              />
            </div>
          );
        })}
      </div>
    );
  }
  if (id === "live-voice-chat") {
    return (
      <div
        aria-hidden="true"
        className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/50 px-2.5 py-2.5"
      >
        <div className="flex items-center gap-2">
          <span className="flex size-7 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
            <Mic className="size-3.5" />
          </span>
          <div className="flex h-7 items-center gap-1">
            {VOICE_BAR_HEIGHTS.map((height, idx) => (
              <span
                key={idx}
                style={{ height }}
                className="w-1 rounded-full bg-emerald-500/80 dark:bg-emerald-400/80"
              />
            ))}
          </div>
        </div>
        <span className="flex items-center gap-1 rounded-full bg-background px-2 py-0.5 text-caption font-medium text-foreground ring-1 ring-border/70 dark:bg-input/50">
          <span className="size-1.5 rounded-full bg-emerald-500" />
          Live
        </span>
      </div>
    );
  }
  if (id === "use-your-computer") {
    return (
      <div
        aria-hidden="true"
        className="mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/50 px-2.5 py-2"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-sky-500/15 text-sky-600 dark:text-sky-400">
            <Laptop className="size-3.5" />
          </span>
          <div className="min-w-0">
            <p className="truncate text-caption font-medium text-foreground">This computer</p>
            <p className="truncate text-caption text-muted-foreground">Per-app approval</p>
          </div>
        </div>
        <span className="flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-caption font-medium text-emerald-700 dark:text-emerald-400">
          <span className="size-1.5 rounded-full bg-emerald-500" />
          On
        </span>
      </div>
    );
  }
  if (id === "dev-sandboxes") {
    return (
      <div
        aria-hidden="true"
        className="mt-2.5 rounded-lg border border-border/60 bg-muted/50 p-2 font-mono text-caption"
      >
        <div className="flex items-center justify-between gap-2 text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <Terminal className="size-3 text-sky-600 dark:text-sky-400" />
            <span className="text-foreground">linux-sandbox</span>
          </span>
          <span className="flex items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-sans text-emerald-700 dark:text-emerald-400">
            <span className="size-1.5 rounded-full bg-emerald-500" />
            Ready
          </span>
        </div>
        <p className="mt-1.5 truncate text-muted-foreground">$ pnpm test --run</p>
      </div>
    );
  }
  return null;
}

/** Non-blocking bottom-left sidebar card announcing curated product updates. */
export function ProductChangelogCard({
  me,
  rpc,
  onMeUpdated,
  onOpenSettings,
  onOpenIntegrations,
  onOpenSkills,
  onOpenTemplates,
  onCreateBot,
  onOpenRoutines,
  entries = PRODUCT_CHANGELOG,
}: {
  me: Pick<Me, "accountCreatedAt" | "dismissedChangelogIds"> | null | undefined;
  rpc: Pick<RpcClient, "preferences"> & {
    analytics?: Pick<RpcClient["analytics"], "changelog">;
  };
  onMeUpdated?: (next: Me) => void;
  onOpenSettings: (section: SettingsSection) => void;
  onOpenIntegrations: () => void;
  onOpenSkills: () => void;
  onOpenTemplates: () => void;
  onCreateBot: () => void;
  onOpenRoutines: () => void;
  entries?: readonly ProductChangelogEntry[];
}) {
  const { t } = useLingui();
  const [optimisticDismissed, setOptimisticDismissed] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const [dialogOpen, setDialogOpen] = useState(false);
  const viewedIds = useRef(new Set<string>());
  const platform = desktopBridge() ? "desktop" : "web";

  const visible = useMemo(() => {
    if (!me) return [];
    const dismissedIds = [...(me.dismissedChangelogIds ?? []), ...optimisticDismissed];
    return visibleProductChangelogEntries({
      entries,
      dismissedIds,
      accountCreatedAt: me.accountCreatedAt,
      platform,
    });
  }, [entries, me, optimisticDismissed, platform]);

  const currentIndex = visible.length > 0 ? Math.min(index, visible.length - 1) : 0;
  const entry = visible[currentIndex];

  function track(entryId: string, action: AnalyticsChangelogAction) {
    const capture = rpc.analytics?.changelog;
    if (!capture) return;
    void bestEffort(
      "report product changelog analytics",
      capture({ entryId, action, surface: platform }),
    );
  }

  useEffect(() => {
    if (!entry || viewedIds.current.has(entry.id)) return;
    viewedIds.current.add(entry.id);
    track(entry.id, "viewed");
  }, [entry?.id]);

  if (!entry) return null;

  function dismiss(ids: readonly string[], recordDismissEntryId?: string) {
    if (recordDismissEntryId) track(recordDismissEntryId, "dismissed");
    setOptimisticDismissed((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return [...next];
    });
    void bestEffort(
      "dismiss product changelog entry",
      rpc.preferences
        .update({ dismissChangelogIds: [...ids] })
        .then((next) => {
          onMeUpdated?.(next);
        })
        .catch((error: unknown) => {
          setOptimisticDismissed((prev) => prev.filter((id) => !ids.includes(id)));
          throw error;
        }),
    );
  }

  function dismissAllVisible() {
    setDialogOpen(false);
    dismiss(
      visible.map((item) => item.id),
      entry?.id,
    );
  }

  function runAction(action: ProductChangelogAction, entryId: string) {
    track(entryId, "cta_clicked");
    setDialogOpen(false);
    dismiss([entryId]);
    switch (action.kind) {
      case "settings":
        onOpenSettings(action.section);
        break;
      case "integrations":
        onOpenIntegrations();
        break;
      case "skills":
        onOpenSkills();
        break;
      case "templates":
        onOpenTemplates();
        break;
      case "new-bot":
        onCreateBot();
        break;
      case "routines":
        onOpenRoutines();
        break;
      case "url":
        window.open(action.href, "_blank", "noopener,noreferrer");
        break;
    }
  }

  return (
    <section
      data-testid="product-changelog-card"
      aria-label={t`What's new`}
      className="relative mx-2.5 rounded-xl border border-border bg-card p-3 text-card-foreground"
    >
      {visible.length === 1 ? (
        <Button
          variant="ghost"
          size="icon-xs"
          className="absolute end-2 top-2.5"
          aria-label={t`Dismiss`}
          onClick={dismissAllVisible}
        >
          <X />
        </Button>
      ) : null}
      {visible.length > 1 ? (
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="text-caption tabular-nums text-muted-foreground">
            {currentIndex + 1}/{visible.length}
          </span>
          <div className="-me-1 flex items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t`Previous update`}
              disabled={currentIndex === 0}
              onClick={() => setIndex((i) => Math.max(0, i - 1))}
            >
              <ChevronLeft />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t`Next update`}
              disabled={currentIndex >= visible.length - 1}
              onClick={() => setIndex((i) => Math.min(visible.length - 1, i + 1))}
            >
              <ChevronRight />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t`Dismiss`}
              onClick={dismissAllVisible}
            >
              <X />
            </Button>
          </div>
        </div>
      ) : null}

      <button
        type="button"
        onClick={() => {
          track(entry.id, "opened_details");
          setDialogOpen(true);
        }}
        className="block w-full cursor-pointer text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 rounded-lg"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-body-sm font-medium text-foreground">{entry.title}</p>
            <p className="mt-0.5 text-label text-muted-foreground">{entry.summary}</p>
          </div>
          {visible.length === 1 ? <span className="w-6 shrink-0" /> : null}
        </div>

        {entry.preview ? (
          <ChangelogPreview id={entry.preview} />
        ) : entry.graphic ? (
          <ChangelogGraphic graphic={entry.graphic} />
        ) : null}
      </button>

      {entry.action && entry.actionLabel ? (
        <Button
          size="sm"
          className="mt-2.5 w-full justify-between"
          onClick={() => runAction(entry.action!, entry.id)}
        >
          <span className="truncate">{entry.actionLabel}</span>
          <ArrowRight className="size-3.5 shrink-0 opacity-80" />
        </Button>
      ) : null}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            {visible.length > 1 ? (
              <div className="mb-1 flex items-center gap-1 text-caption tabular-nums text-muted-foreground">
                <span>
                  {currentIndex + 1}/{visible.length}
                </span>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t`Previous update`}
                  disabled={currentIndex === 0}
                  onClick={() => setIndex((i) => Math.max(0, i - 1))}
                >
                  <ChevronLeft />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t`Next update`}
                  disabled={currentIndex >= visible.length - 1}
                  onClick={() => setIndex((i) => Math.min(visible.length - 1, i + 1))}
                >
                  <ChevronRight />
                </Button>
              </div>
            ) : null}
            <DialogTitle>{entry.title}</DialogTitle>
            <DialogDescription>{entry.details ?? entry.summary}</DialogDescription>
          </DialogHeader>

          {entry.preview ? (
            <ChangelogPreview id={entry.preview} />
          ) : entry.graphic ? (
            <ChangelogGraphic graphic={entry.graphic} />
          ) : null}

          <DialogFooter className="mt-2 sm:justify-between">
            {entry.readMoreUrl ? (
              <a
                href={entry.readMoreUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => track(entry.id, "read_more_clicked")}
                className={buttonVariants({ variant: "outline", size: "sm" })}
              >
                <Trans>Read more</Trans>
                <ExternalLink className="size-3.5 text-muted-foreground" />
              </a>
            ) : (
              <span />
            )}
            {entry.action && entry.actionLabel ? (
              <Button size="sm" onClick={() => runAction(entry.action!, entry.id)}>
                <span>{entry.actionLabel}</span>
                <ArrowRight className="size-3.5 opacity-80" />
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
