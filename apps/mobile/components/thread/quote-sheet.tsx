import { t } from "@lingui/core/macro";
import { truncateReplyQuote } from "@rakazo/contracts";
import { typeScale } from "@rakazo/ui-tokens";
import { useMemo, useState } from "react";
import { TextInput } from "react-native";
import type { MobileMessage } from "../../lib/api/mobile-types";
import { quotableMessageSegments } from "../../lib/messages/message-presentation";
import { useMobileTokens } from "../../lib/native/native";
import { FormModalSheet } from "../native/form-modal-sheet";

export function QuoteSheet({
  message,
  onCancel,
  onQuote,
}: {
  message: MobileMessage;
  onCancel: () => void;
  onQuote: (excerpt: string) => void;
}) {
  const tokens = useMobileTokens();
  const segments = useMemo(() => quotableMessageSegments(message.role, message.blocks), [message]);
  const [selection, setSelection] = useState<{
    segment: number;
    start: number;
    end: number;
  } | null>(null);
  const [revision, setRevision] = useState(0);
  const selectedText = selection === null ? undefined : segments[selection.segment];
  const start = selection ? Math.min(selection.start, selection.end) : 0;
  const end = selection ? Math.max(selection.start, selection.end) : 0;
  const excerpt =
    selectedText === undefined ? "" : truncateReplyQuote(selectedText.slice(start, end).trim());

  return (
    <FormModalSheet
      confirmLabel={t`Quote`}
      canConfirm={Boolean(excerpt)}
      onClose={onCancel}
      onConfirm={() => onQuote(excerpt)}
      sheetStyle={{ backgroundColor: tokens.background }}
      contentContainerStyle={{ paddingHorizontal: 20, gap: 0 }}
    >
      {segments.map((text, index) => (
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
      ))}
    </FormModalSheet>
  );
}
