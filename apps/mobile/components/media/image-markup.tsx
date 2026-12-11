import { useLingui } from "@lingui/react/macro";
import type { ImageMarkupSource } from "@rakazo/chat-ui/image-markup";
import { useImageMarkup } from "@rakazo/chat-ui/image-markup";
import type { ImageMark, ImageMarkPoint } from "@rakazo/contracts";
import {
  IMAGE_MARK_COLOR,
  IMAGE_MARK_EDGE_COLOR,
  IMAGE_MARK_LAYERS,
  IMAGE_MARK_NOTE_MAX_LENGTH,
  imageMarkAnchor,
  imageMarkBox,
  imageMarkPointAt,
} from "@rakazo/contracts";
import { useState } from "react";
import {
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Svg, { G, Polyline, Rect } from "react-native-svg";
import { errorText } from "../../lib/api/user-error";
import type { ImageSize } from "../../lib/messages/inline-image";
import { fitImageSize } from "../../lib/messages/inline-image";
import { useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { GlassIconButton } from "../native/glass-icon-button";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSegmentedControl } from "../native/native-segmented-control";

function MarkShape({ mark, size }: { mark: ImageMark; size: ImageSize }) {
  if (mark.kind === "stroke")
    return (
      <Polyline
        points={mark.points.map(([x, y]) => `${x * size.width},${y * size.height}`).join(" ")}
      />
    );
  if (mark.kind !== "box") return null;
  const box = imageMarkBox(mark);
  return (
    <Rect
      x={box.x * size.width}
      y={box.y * size.height}
      width={box.width * size.width}
      height={box.height * size.height}
    />
  );
}

/**
 * Marks drawn over a chat picture, each with a note, sent back to the chat as the picture and a
 * marked copy with the notes numbered to match, so a bot can make the change.
 */
export function ImageMarkup({
  source,
  uri,
  natural,
  onCancel,
  onSent,
}: {
  source: ImageMarkupSource;
  uri: string;
  natural: ImageSize;
  onCancel: () => void;
  onSent: () => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const markup = useImageMarkup(source);
  const { marks, notes, shown } = markup;
  const [imageFailed, setImageFailed] = useState(false);
  const [area, setArea] = useState<ImageSize | null>(null);
  const size = area && fitImageSize(natural, area.width, area.height);
  const sending = useSave({
    save: (clientNonce: string, send) =>
      markup.send(clientNonce, {
        markUp: (input) => send("artifacts/markUp", input),
        send: (input) => send("threads/send", input),
        remove: (input) => send("artifacts/remove", input),
      }),
    onSaved: onSent,
    onFailed: (error) => Alert.alert(t`Could not send`, errorText(error, t`Try again.`)),
    closesScreen: true,
  });

  const pointAt = (x: number, y: number): ImageMarkPoint =>
    size ? imageMarkPointAt(x, y, size.width, size.height) : [0, 0];
  const draw = Gesture.Pan()
    .runOnJS(true)
    .minDistance(0)
    .maxPointers(1)
    .enabled(!(markup.full || sending.pending || imageFailed))
    .onBegin((event) => markup.start(pointAt(event.x, event.y)))
    .onUpdate((event) => markup.extend(pointAt(event.x, event.y)))
    // A second finger or the system cancelling the gesture leaves no mark behind.
    .onFinalize((_event, success) => {
      markup.finish(success);
    });
  const badge = { backgroundColor: IMAGE_MARK_COLOR, borderColor: IMAGE_MARK_EDGE_COLOR };

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <View
        style={styles.area}
        onLayout={(event) => {
          const { width, height } = event.nativeEvent.layout;
          if (width > 0 && height > 0) setArea({ width, height });
        }}
      >
        {size ? (
          <GestureDetector gesture={draw}>
            <View style={size}>
              <Image
                source={{ uri }}
                style={size}
                accessibilityIgnoresInvertColors
                onError={() => setImageFailed(true)}
              />
              <Svg style={StyleSheet.absoluteFill} pointerEvents="none">
                {IMAGE_MARK_LAYERS.map(([color, width]) => (
                  <G
                    key={color}
                    fill="none"
                    stroke={color}
                    strokeWidth={width}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    {shown.map((mark, index) => (
                      <MarkShape key={index} mark={mark} size={size} />
                    ))}
                  </G>
                ))}
              </Svg>
              {shown.map((mark, index) => {
                const [x, y] = imageMarkAnchor(mark);
                return (
                  <View
                    key={index}
                    pointerEvents="none"
                    style={[
                      styles.badge,
                      styles.floating,
                      badge,
                      { left: x * size.width - 12, top: y * size.height - 12 },
                    ]}
                  >
                    <Text style={styles.badgeText}>{index + 1}</Text>
                  </View>
                );
              })}
            </View>
          </GestureDetector>
        ) : null}
      </View>
      <View style={[styles.panel, { backgroundColor: tokens.card }]}>
        {marks.length ? (
          <ScrollView style={styles.notes} keyboardShouldPersistTaps="handled">
            {marks.map((_, index) => (
              <View key={index} style={styles.note}>
                <View style={[styles.badge, badge]}>
                  <Text style={styles.badgeText}>{index + 1}</Text>
                </View>
                <TextInput
                  autoFocus={index === marks.length - 1}
                  accessibilityLabel={t`Note ${index + 1}`}
                  placeholder={t`What should change?`}
                  placeholderTextColor={tokens.mutedForeground}
                  maxLength={IMAGE_MARK_NOTE_MAX_LENGTH}
                  editable={!sending.pending}
                  value={notes[index] ?? ""}
                  onChangeText={(value) => markup.setNote(index, value)}
                  style={[styles.input, { color: tokens.foreground }]}
                />
              </View>
            ))}
          </ScrollView>
        ) : null}
        <View style={styles.tools}>
          <View style={styles.toolPicker}>
            <NativeSegmentedControl
              accessibilityLabel={t`Mark`}
              value={markup.tool}
              onChange={markup.setTool}
              options={[
                { value: "stroke", label: t`Draw` },
                { value: "box", label: t`Box` },
                { value: "pin", label: t`Pin` },
              ]}
            />
          </View>
          <GlassIconButton
            accessibilityLabel={t`Undo`}
            ios="arrow.uturn.backward"
            android="arrow-undo"
            disabled={!marks.length || sending.pending}
            onPress={markup.undo}
          />
        </View>
        <View style={styles.tools}>
          <NativeActionButton
            label={t`Cancel`}
            prominence="secondary"
            fill
            style={styles.action}
            disabled={sending.pending}
            onPress={onCancel}
          />
          <NativeActionButton
            label={t`Send`}
            fill
            style={styles.action}
            busy={sending.pending}
            disabled={imageFailed || !markup.message}
            onPress={() => sending.run(markup.sendNonce())}
          />
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, alignSelf: "stretch" },
  area: { flex: 1, alignItems: "center", justifyContent: "center" },
  panel: { gap: 10, padding: 12, borderRadius: 16, marginHorizontal: 12, marginBottom: 8 },
  notes: { maxHeight: 160 },
  note: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 },
  input: { flex: 1, fontSize: 16 },
  tools: { flexDirection: "row", alignItems: "center", gap: 8 },
  toolPicker: { flex: 1 },
  action: { flex: 1 },
  floating: { position: "absolute" },
  badge: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: { color: IMAGE_MARK_EDGE_COLOR, fontSize: 12, fontWeight: "600" },
});
