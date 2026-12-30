import { Trans, useLingui } from "@lingui/react/macro";
import type { MemorySuggestion } from "@rakazo/contracts";
import { MEMORY_SUGGESTION_MAX_LENGTH } from "@rakazo/contracts/bot-memory";
import { writeSaved } from "@rakazo/core/query";
import { Button, SectionHeading, Textarea } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Pencil, X } from "lucide-react";
import { useState } from "react";
import { useSave, useSpaceQueries } from "../../../lib/query/query";

const NO_SUGGESTIONS: MemorySuggestion[] = [];

type Review = { suggestionId: string; decision: "approve" | "reject"; content?: string };

/** Team learnings a private bot suggested, approved into its memory by its reviewers. */
export function MemorySuggestionsSection({ botId }: { botId: string }) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const queryClient = useQueryClient();
  const list = queries.memory.suggestions.queryOptions({ input: { botId } });
  const { data } = useQuery({ ...list, refetchOnMount: "always" });
  const canReview = data?.canReview ?? false;
  const suggestions = data?.suggestions ?? NO_SUGGESTIONS;
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const review = useSave({
    failed: t`Could not save`,
    stale: [list.queryKey, queries.memory.list.key(), queries.memory.budget.key()],
    save: async (input: Review, rpc) => {
      await rpc.memory.reviewSuggestion(input);
      await writeSaved(queryClient, list.queryKey, (current) =>
        current
          ? {
              ...current,
              suggestions: current.suggestions.filter((entry) => entry.id !== input.suggestionId),
            }
          : current,
      );
    },
    onSaved: (_saved, input) => {
      if (input.suggestionId === editingId) setEditingId(null);
    },
  });
  const busy = review.pending;

  function approveEdit(suggestion: MemorySuggestion) {
    const content = draft.trim();
    if (!content) return;
    review.run({
      suggestionId: suggestion.id,
      decision: "approve",
      ...(content === suggestion.content ? {} : { content }),
    });
  }

  if (!suggestions.length) return null;

  return (
    <div className="mt-6" data-testid="bot-memory-suggestions">
      <SectionHeading variant="label" className="mb-2">
        <Trans>Suggestions</Trans>
      </SectionHeading>
      <div className="rounded-xl bg-muted/50 p-4">
        {suggestions.map((suggestion) => (
          <div
            key={suggestion.id}
            data-testid="memory-suggestion"
            className="-mx-2.5 rounded-lg px-2.5 py-2"
          >
            {editingId === suggestion.id ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  approveEdit(suggestion);
                }}
              >
                <Textarea
                  autoFocus
                  aria-label={t`Edit suggestion`}
                  value={draft}
                  maxLength={MEMORY_SUGGESTION_MAX_LENGTH}
                  disabled={busy}
                  onChange={(event) => setDraft(event.target.value)}
                  className="min-h-16 max-h-96 resize-none field-sizing-content"
                  dir="auto"
                />
                <div className="mt-2 flex gap-2">
                  <Button
                    type="submit"
                    variant="secondary"
                    size="sm"
                    disabled={busy || !draft.trim()}
                  >
                    <Trans>Approve</Trans>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => setEditingId(null)}
                  >
                    <Trans>Cancel</Trans>
                  </Button>
                </div>
              </form>
            ) : (
              <div className="flex items-start gap-2">
                <div
                  className="min-w-0 flex-1 whitespace-pre-wrap break-words text-body text-foreground"
                  dir="auto"
                >
                  {suggestion.content}
                </div>
                {canReview ? (
                  <div className="-mt-0.5 flex shrink-0 gap-0.5 text-muted-foreground">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t`Approve`}
                      title={t`Approve`}
                      disabled={busy}
                      onClick={() =>
                        review.run({ suggestionId: suggestion.id, decision: "approve" })
                      }
                    >
                      <Check />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t`Edit`}
                      title={t`Edit`}
                      disabled={busy}
                      onClick={() => {
                        setDraft(suggestion.content);
                        setEditingId(suggestion.id);
                      }}
                    >
                      <Pencil />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t`Decline`}
                      title={t`Decline`}
                      disabled={busy}
                      onClick={() =>
                        review.run({ suggestionId: suggestion.id, decision: "reject" })
                      }
                    >
                      <X />
                    </Button>
                  </div>
                ) : null}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
