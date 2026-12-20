import { t } from "@lingui/core/macro";
import { REPLY_QUOTE_COMMENT_MAX_LENGTH, truncateReplyQuote } from "@rakazo/contracts";
import { typeScale } from "@rakazo/ui-tokens";
import { useMemo, useState } from "react";
import { Text, TextInput } from "react-native";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { quotableMessageSegments } from "../../lib/messages/message-presentation";
import { useMobileTokens } from "../../lib/native/native";
import type { ArmedQuote } from "../../lib/thread/send/thread-send";
import { FormModalSheet } from "../native/form-modal-sheet";

export function QuoteSheet({
  message,
  onCancel,
  onQuote,
  quotes,
  editing,
}: {
  onCancel: () => void;
  onQuote: (excerpt: string, comment: string) => void;
} & (
  | { message: MobileMessage; quotes: readonly ArmedQuote[]; editing?: ArmedQuote }
  | { message?: never; quotes?: never; editing: Pick<ArmedQuote, "text" | "comment"> }
)) {
  const tokens = useMobileTokens();
  const segments = useMemo(
    () => (message ? quotableMessageSegments(message.role, message.blocks) : []),
    [message],
  );
  const [selection, setSelection] = useState<{
    segment: number;
    start: number;
    end: number;
  } | null>(null);
  const [picked, setPicked] = useState(editing?.text ?? "");
  const [value, setValue] = useState(editing?.comment ?? "");
  const [revision, setRevision] = useState(0);
  const selectedText = selection === null ? undefined : segments[selection.segment];
  const start = selection ? Math.min(selection.start, selection.end) : 0;
  const end = selection ? Math.max(selection.start, selection.end) : 0;
  const excerpt =
    selectedText === undefined ? "" : truncateReplyQuote(selectedText.slice(start, end).trim());

  return (
    <FormModalSheet
      confirmLabel={picked ? t`Save` : t`Cite`}
      canConfirm={Boolean(picked || excerpt)}
      onClose={onCancel}
      onConfirm={() => {
        if (picked) {
          onQuote(picked, value);
          return;
        }
        if (!message) return;
        const existing = quotes.find((q) => q.message.id === message.id && q.text === excerpt);
        setValue(existing?.comment ?? "");
        setPicked(excerpt);
      }}
      automaticallyAdjustKeyboardInsets
      sheetStyle={{ backgroundColor: tokens.background }}
      contentContainerStyle={{ paddingHorizontal: 20, gap: picked ? 16 : 0 }}
    >
      {picked ? (
        <>
          <Text numberOfLines={4} style={{ ...typeScale.footnote, color: tokens.mutedForeground }}>
            {picked}
          </Text>
          <TextInput
            autoFocus
            multiline
            maxLength={REPLY_QUOTE_COMMENT_MAX_LENGTH}
            value={value}
            onChangeText={setValue}
            accessibilityLabel={t`Add a comment`}
            placeholder={t`Add an optional comment…`}
            placeholderTextColor={tokens.mutedForeground}
            style={{
              ...typeScale.body,
              color: tokens.foreground,
              padding: 0,
              textAlignVertical: "top",
            }}
          />
        </>
      ) : (
        segments.map((text, index) => (
          <TextInput
            key={`${index}:${revision}`}
            multiline
            scrollEnabled={false}
            showSoftInputOnFocus={false}
            value={text}
            // Any edit (paste, hardware keyboard, dictation) remounts the
            // field with the source text — the excerpt slices the original,
            // so the displayed text must never diverge from it.
            onChangeText={() => setRevision((value) => value + 1)}
            style={{
              color: tokens.foreground,
              ...typeScale.body,
              padding: 0,
              marginTop: index === 0 ? 0 : 12,
              textAlignVertical: "top",
            }}
            onSelectionChange={(event) => {
              const range = event.nativeEvent.selection;
              // A collapsed caret (tap, focus change, the Quote press
              // itself) keeps the last real span armed.
              if (range.start === range.end) return;
              setSelection({ segment: index, ...range });
            }}
          />
        ))
      )}
    </FormModalSheet>
  );
}
