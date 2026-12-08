import type { ToolIconName } from "@rakazo/core";
import { cn } from "@rakazo/ui-web/lib/utils";
import type { LucideIcon } from "lucide-react";
import {
  BarChart3,
  Bot,
  Brain,
  Calendar,
  CheckSquare,
  Clock,
  FileText,
  Folder,
  Globe,
  Image,
  Kanban,
  KeyRound,
  Layout,
  Mail,
  MessageSquare,
  Monitor,
  PenLine,
  Phone,
  Plug,
  Search,
  ShoppingBag,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Video,
  Wrench,
} from "lucide-react";

const TOOL_ICONS: Record<ToolIconName, LucideIcon> = {
  terminal: Terminal,
  monitor: Monitor,
  globe: Globe,
  search: Search,
  "file-text": FileText,
  folder: Folder,
  mail: Mail,
  calendar: Calendar,
  "check-square": CheckSquare,
  kanban: Kanban,
  clock: Clock,
  image: Image,
  video: Video,
  "bar-chart": BarChart3,
  layout: Layout,
  brain: Brain,
  key: KeyRound,
  plug: Plug,
  bot: Bot,
  message: MessageSquare,
  "pen-line": PenLine,
  phone: Phone,
  "shopping-bag": ShoppingBag,
  sparkles: Sparkles,
  sliders: SlidersHorizontal,
  wrench: Wrench,
};

export function ToolIcon({
  name,
  size = 14,
  className,
}: {
  name: ToolIconName;
  size?: number;
  className?: string;
}) {
  const Icon = TOOL_ICONS[name];
  return <Icon aria-hidden size={size} strokeWidth={1.8} className={className} />;
}

export function ToolActivityChip({
  icon,
  label,
  elapsed,
  shimmer = true,
  className,
}: {
  icon: ToolIconName;
  label: string;
  elapsed?: string | null;
  shimmer?: boolean;
  className?: string;
}) {
  return (
    <span
      data-slot="tool-activity-chip"
      dir="auto"
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full bg-muted/70 px-2.5 py-0.5 text-body-sm text-muted-foreground",
        className,
      )}
    >
      <ToolIcon name={icon} size={14} className="shrink-0" />
      <span className={cn("truncate", shimmer && "text-shimmer")}>{label}</span>
      {elapsed ? (
        <span className="shrink-0 tabular-nums text-muted-foreground/75">{elapsed}</span>
      ) : null}
    </span>
  );
}
