import { useLingui } from "@lingui/react/macro";
import type { ImageMark, ImageMarkPoint } from "@rakazo/contracts";
import {
  extendImageMark,
  finishedImageMark,
  IMAGE_MARK_COLOR,
  IMAGE_MARK_EDGE_COLOR,
  IMAGE_MARK_LAYERS,
  IMAGE_MARK_NOTE_MAX_LENGTH,
  IMAGE_MARKS_MAX,
  imageMarkAnchor,
  imageMarkupMessage,
} from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { useEffect, useRef, useState } from "react";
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
import type { MobileArtifactTarget } from "../../lib/artifacts/artifact-open";
import type { ImageSize } from "../../lib/messages/inline-image";
import { fitImageSize } from "../../lib/messages/inline-image";
import { useMobileTokens } from "../../lib/native/native";
import { useSave } from "../../lib/query/query";
import { GlassIconButton } from "../native/glass-icon-button";
import { NativeActionButton } from "../native/native-action-button";
import { NativeSegmentedControl } from "../native/native-segmented-control";

type Tool = ImageMark["kind"];

const clamp = (value: number) => Math.min(1, Math.max(0, value));

function MarkShape({ mark, size }: { mark: ImageMark; size: ImageSize }) {
  if (mark.kind === "stroke")
    return (
      <Polyline
        points={mark.points.map(([x, y]) => `${x * size.width},${y * size.height}`).join(" ")}
      />
    );
  if (mark.kind !== "box") return null;
  const [x, y] = imageMarkAnchor(mark);
  return (
    <Rect
      x={x * size.width}
      y={y * size.height}
      width={Math.abs(mark.to[0] - mark.from[0]) * size.width}
      height={Math.abs(mark.to[1] - mark.from[1]) * size.height}
    />
  );
}

/**
 * Marks drawn over a chat picture, each with a note, sent back to the chat as the picture and a
 * marked copy with the notes numbered to match, so a bot can make the change.
 */
export function ImageMarkup({
  threadTarget,
  artifactId,
  uri,
  natural,
  onCancel,
  onSent,
}: {
  threadTarget: MobileArtifactTarget;
  artifactId: string;
  uri: string;
  natural: ImageSize;
  onCancel: () => void;
  onSent: () => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const [tool, setTool] = useState<Tool>("stroke");
  const [marks, setMarks] = useState<ImageMark[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [drawing, setDrawing] = useState<ImageMark | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  // The gesture's own copy, read between renders.
  const current = useRef<ImageMark | null>(null);
  const [area, setArea] = useState<ImageSize | null>(null);
  const size = area && fitImageSize(natural, area.width, area.height);
  // Kept until the marks change, so sending again after a failure reuses the copy already made.
  const markedNonce = useRef<string | null>(null);
  // Kept until the marks or a note change, so a send whose answer was lost is not posted twice.
  const sendNonce = useRef<string | null>(null);
  // Leaving the editor while the copy is made drops the request, which is not posted unseen.
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const sending = useSave({
    save: async (clientNonce: string, send) => {
      markedNonce.current ??= newClientId();
      const marked = await send("artifacts/markUp", {
        ...threadTarget,
        artifactId,
        marks,
        clientNonce: `${markedNonce.current}:marked`,
      });
      if (!open.current) return;
      await send("threads/send", {
        ...threadTarget,
        artifactIds: [artifactId, marked.id],
        text: imageMarkupMessage(notes),
        imageHandling: "confirm",
        clientNonce,
      });
    },
    onSaved: onSent,
    onFailed: (error) => Alert.alert(t`Could not send`, errorText(error, t`Try again.`)),
    closesScreen: true,
  });
  const sendNonceFor = () => {
    sendNonce.current ??= newClientId();
    return sendNonce.current;
  };
  const full = marks.length >= IMAGE_MARKS_MAX || sending.pending || imageFailed;

  const pointAt = (x: number, y: number): ImageMarkPoint =>
    size ? [clamp(x / size.width), clamp(y / size.height)] : [0, 0];
  const add = (mark: ImageMark) => {
    markedNonce.current = null;
    sendNonce.current = null;
    setMarks((now) => [...now, mark]);
    setNotes((now) => [...now, ""]);
  };
  const draw = Gesture.Pan()
    .runOnJS(true)
    .minDistance(0)
    .maxPointers(1)
    .enabled(!full)
    .onBegin((event) => {
      const at = pointAt(event.x, event.y);
      current.current =
        tool === "pin"
          ? { kind: "pin", at }
          : tool === "box"
            ? { kind: "box", from: at, to: at }
            : { kind: "stroke", points: [at] };
      setDrawing(current.current);
    })
    .onUpdate((event) => {
      if (!current.current) return;
      current.current = extendImageMark(current.current, pointAt(event.x, event.y));
      setDrawing(current.current);
    })
    .onFinalize((_event, success) => {
      // A second finger or the system cancelling the gesture leaves no mark behind.
      const mark = success && current.current && finishedImageMark(current.current);
      current.current = null;
      setDrawing(null);
      if (mark) add(mark);
    });
  const shown = drawing ? [...marks, drawing] : marks;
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
                  onChangeText={(value) => {
                    sendNonce.current = null;
                    setNotes((now) => now.map((note, at) => (at === index ? value : note)));
                  }}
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
              value={tool}
              onChange={setTool}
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
            onPress={() => {
              markedNonce.current = null;
              sendNonce.current = null;
              setMarks((now) => now.slice(0, -1));
              setNotes((now) => now.slice(0, -1));
            }}
          />
        </View>
        <View style={styles.tools}>
          <NativeActionButton
            label={t`Cancel`}
            prominence="secondary"
            fill
            style={styles.action}
            onPress={onCancel}
          />
          <NativeActionButton
            label={t`Send`}
            fill
            style={styles.action}
            busy={sending.pending}
            disabled={imageFailed || !imageMarkupMessage(notes)}
            onPress={() => sending.run(sendNonceFor())}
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
