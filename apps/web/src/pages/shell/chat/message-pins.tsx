import { Trans, useLingui } from "@lingui/react/macro";
import type { PageSummary, PinnedMessage } from "@rakazo/contracts";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  toast,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { FileText, Pin } from "lucide-react";
import type { ReactNode } from "react";
import { createContext, useContext, useMemo, useRef } from "react";
import { useOpenPage } from "../../../lib/pages/pages";
import type { ChatTarget } from "../../../lib/query/query";
import { useSave, useSpaceQueries } from "../../../lib/query/query";
import { errorText } from "../../../lib/query/user-error";

type PinInput = { messageId: string; pinned: boolean };

const MessagePinsContext = createContext<{
  pages: readonly Pick<PageSummary, "id" | "title">[];
  pins: readonly PinnedMessage[];
  ids: ReadonlySet<string>;
  setPin?: (input: PinInput) => void;
  onJump?: (messageId: string) => void;
} | null>(null);

export function MessagePinsProvider({
  target,
  onJump,
  children,
}: {
  target?: ChatTarget;
  onJump?: (messageId: string) => void;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const read = queries.threads.pins.queryOptions({
    input: target ?? {},
    enabled: Boolean(target),
  });
  const { data } = useQuery(read);
  const { data: pages } = useQuery({
    ...queries.pages.chatPins.queryOptions({ input: target ?? {} }),
    enabled: Boolean(target),
  });
  const save = useSave<PinInput>({
    save: (input, rpc) => rpc.threads.setPin({ ...target, ...input }),
    stale: [read.queryKey],
    onFailed: (error) => toast.error(errorText(error, t`Could not save`)),
  });
  const run = useRef(save.run);
  run.current = save.run;
  const value = useMemo(
    () => ({
      pages: pages ?? [],
      pins: data ?? [],
      ids: new Set(data?.map((pin) => pin.messageId)),
      setPin: data && !save.pending ? (input: PinInput) => run.current(input) : undefined,
      onJump,
    }),
    [data, save.pending, onJump, pages],
  );
  return <MessagePinsContext value={value}>{children}</MessagePinsContext>;
}

export function useMessagePins() {
  return useContext(MessagePinsContext);
}

export function MessagePinsMenu() {
  const { t } = useLingui();
  const model = useMessagePins();
  const openPage = useOpenPage();
  if (!model?.pins.length && !model?.pages.length) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={model.pages.length ? t`Pinned` : t`Pinned messages`}
        render={<Button variant="floating" size="icon-lg" className="app-no-drag" />}
      >
        <Pin strokeWidth={1.75} className="size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={8} className="max-h-72 w-60 overflow-y-auto">
        {model.pages.map((page) => (
          <DropdownMenuItem key={page.id} onClick={() => openPage(page.id)}>
            <FileText />
            <span className="truncate" dir="auto">
              {page.title}
            </span>
          </DropdownMenuItem>
        ))}
        {model.pins.map((pin) => (
          <DropdownMenuItem key={pin.messageId} onClick={() => model.onJump?.(pin.messageId)}>
            <span className="truncate" dir="auto">
              {pin.text || (pin.image ? <Trans>Image</Trans> : <Trans>Message</Trans>)}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
