import { Trans, useLingui } from "@lingui/react/macro";
import type { McpSourcePreset } from "@rakazo/contracts";
import { addMenuPresets } from "@rakazo/core";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@rakazo/ui-web";
import { Plus } from "lucide-react";
import type { SourceKind } from "./source-form";

/** The + menu: a plugin from GitHub, a custom connector, or the MCP and domain catalogs. */
export function AddMenu({
  presets,
  onGithub,
  onSource,
  onBrowseMcp,
  onDomainSearch,
  onOpenMcp,
  onAddMcp,
}: {
  presets: McpSourcePreset[];
  onGithub: () => void;
  onSource: (kind: SourceKind, preset?: McpSourcePreset) => void;
  onBrowseMcp: () => void;
  /** Only where the deployment offers the domain catalog. */
  onDomainSearch?: () => void;
  onOpenMcp?: () => void;
  /** Adds an MCP server where the bots that use it can be chosen; without it, a tool source. */
  onAddMcp?: () => void;
}) {
  const { t } = useLingui();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" size="icon-sm" aria-label={t`Add custom`} />}
      >
        <Plus />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuItem onClick={() => (onAddMcp ? onAddMcp() : onSource("mcp"))}>
          <Trans>MCP server</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => onSource("api")}>OpenAPI</DropdownMenuItem>
        <DropdownMenuItem onClick={() => onSource("graphql")}>GraphQL</DropdownMenuItem>
        {addMenuPresets(presets).map((preset) => (
          <DropdownMenuItem key={preset.id} onClick={() => onSource("mcp", preset)}>
            {preset.name}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onGithub}>
          <Trans>From GitHub</Trans>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onBrowseMcp}>
          <Trans>Browse MCP servers</Trans>
        </DropdownMenuItem>
        {onDomainSearch ? (
          <DropdownMenuItem onClick={onDomainSearch}>
            <Trans>Search by domain</Trans>
          </DropdownMenuItem>
        ) : null}
        {onOpenMcp ? (
          <DropdownMenuItem onClick={onOpenMcp}>
            <Trans>Manage MCP servers</Trans>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
