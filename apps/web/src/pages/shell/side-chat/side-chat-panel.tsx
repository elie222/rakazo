import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown, RemoteImagesContext } from "@rakazo/chat-ui/web";
import type { Bot, SideChatTurn } from "@rakazo/contracts";
import { SIDE_CHAT_MAX_TURNS, SIDE_QUESTION_MAX_LENGTH } from "@rakazo/contracts";
import { Button, Spinner, Textarea, toast } from "@rakazo/ui-web";
import { ArrowUp, X } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import { PanelHeader } from "../panel-header";
import { currentSideChatSeed, subscribeSideChatSeed, takeSideChatSeed } from "./side-chat-seed";

type Turn = { question: string; answer?: string };

/**
 * A private side chat beside a bot's chat. It reads the chat for context, but its questions and
 * answers stay here and are gone once the panel closes.
 */
export function SideChatPanel({
  rpc,
  bot,
  onClose,
}: {
  rpc: ReturnType<typeof createSpaceRpc>;
  bot: Bot;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const asking = turns.at(-1)?.answer === undefined && turns.length > 0;
  const seed = useSyncExternalStore(subscribeSideChatSeed, currentSideChatSeed, () => null);

  // `fromDraft` is true only when the panel's own field sent the question, so a /btw question
  // from the main composer never clears what someone is typing here.
  async function ask(question: string, fromDraft: boolean) {
    const earlier = turns.filter((turn): turn is SideChatTurn => turn.answer !== undefined);
    setTurns([...earlier, { question }]);
    if (fromDraft) setDraft("");
    try {
      const { answer } = await rpc.threads.sideQuestion({
        botId: bot.id,
        question,
        turns: earlier.slice(-SIDE_CHAT_MAX_TURNS),
      });
      setTurns([...earlier, { question, answer }]);
    } catch (error) {
      setTurns(earlier);
      // Keep anything typed while the answer was loading.
      setDraft((current) => (current.trim() ? current : question));
      toast.error(errorText(error, t`Couldn’t answer the side question. Try again.`));
    }
  }

  // Asks each seed once, as it arrives. A seed that arrives during an answer waits for it.
  useEffect(() => {
    if (asking || !seed) return;
    const question = takeSideChatSeed(bot.id);
    if (question) void ask(question, false);
  }, [seed, bot.id, asking]);

  function submit() {
    const question = draft.trim();
    if (question && !asking) void ask(question, true);
  }

  return (
    <div className="flex min-h-full flex-col">
      <PanelHeader>
        <span className="text-body text-muted-foreground">
          <Trans>Side chat</Trans>
        </span>
        <Button variant="floating" size="icon-lg" aria-label={t`Close side chat`} onClick={onClose}>
          <X className="size-4.5" strokeWidth={1.75} />
        </Button>
      </PanelHeader>
      <ol className="flex flex-1 flex-col gap-4" aria-live="polite">
        {turns.map((turn, index) => (
          // Turns are only appended or dropped from the end, so the index is stable.
          <li key={index} className="flex flex-col gap-2">
            <p className="self-end rounded-2xl bg-muted px-3 py-2 text-body whitespace-pre-wrap">
              {turn.question}
            </p>
            {turn.answer === undefined ? (
              <Spinner className="text-muted-foreground" aria-label={t`Answering`} />
            ) : (
              <div className="text-body">
                {/* Side turns are private. An image URL in an answer could carry them to
                    another host, so remote images wait for a tap here. */}
                <RemoteImagesContext.Provider value={false}>
                  <ChatMarkdown>{turn.answer}</ChatMarkdown>
                </RemoteImagesContext.Provider>
              </div>
            )}
          </li>
        ))}
      </ol>
      <form
        className="sticky bottom-0 flex items-end gap-2 bg-background pt-3"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Textarea
          value={draft}
          maxLength={SIDE_QUESTION_MAX_LENGTH}
          rows={1}
          className="min-h-9 resize-none"
          aria-label={t`Side question`}
          placeholder={t`Ask about this chat`}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <Button type="submit" size="icon-lg" aria-label={t`Ask`} disabled={asking || !draft.trim()}>
          <ArrowUp className="size-4.5" strokeWidth={1.75} />
        </Button>
      </form>
    </div>
  );
}
