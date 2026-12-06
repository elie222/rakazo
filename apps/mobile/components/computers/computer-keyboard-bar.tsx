import { useLingui } from "@lingui/react/macro";
import * as Clipboard from "expo-clipboard";
import type { Ref } from "react";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { TextInputInstance } from "react-native";
import { Alert, StyleSheet, TextInput, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type {
  ComputerKeyboardCommand,
  ComputerKeyName,
} from "../../lib/computers/computer-keyboard";
import {
  commandsForKeyboardChange,
  computerKeyboardChanges,
  computerPastePlan,
  isMultiLineInsert,
} from "../../lib/computers/computer-keyboard";
import { useMobileTokens, useResolvedAppearance } from "../../lib/native/native";
import { NativeActionButton } from "../native/native-action-button";

// Some Android keyboards report a Backspace key press just after the change that deleted with it.
const DELETE_KEY_PRESS_MS = 50;

export type ComputerKeyboardBarHandle = {
  /** Closes the phone keyboard for good. False when it was not open. */
  closeKeyboard: () => boolean;
};

export function ComputerKeyboardBar({
  ref,
  active,
  keyboardSession,
  pasteSupport,
  onCommand,
}: {
  ref?: Ref<ComputerKeyboardBarHandle>;
  /** False once the screen is closing; the bar can stay mounted while it animates away. */
  active: boolean;
  /** Changes with each loaded screen page, which starts out not knowing the keyboard's state. */
  keyboardSession: string;
  /** Whether this screen page takes the paste command. Null until the page reports in. */
  pasteSupport: boolean | null;
  onCommand: (command: ComputerKeyboardCommand) => void;
}) {
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const appearance = useResolvedAppearance();
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardState((state) => state.isVisible);
  const inputRef = useRef<TextInputInstance>(null);
  // The field's text as last handled, updated at once. A keystroke can be reported twice before
  // React re-renders; measured from here, the repeat finds nothing new to send.
  const handled = useRef("");
  const deletedAt = useRef<number | null>(null);
  const backspacePressed = useRef(false);
  // On from the keyboard toggle until an explicit close; while on, a blur gives focus straight back.
  const keepOpen = useRef(false);
  const control = useRef(false);
  const [open, setOpen] = useState(false);
  const [controlHeld, setControlHeld] = useState(false);

  // Backgrounding is left to iOS, which keeps the keyboard and brings it back on return. A blur
  // while in the background is never seen by the keyboard tracking, which leaves a gap.
  useEffect(
    () => () => {
      keepOpen.current = false;
    },
    [],
  );

  useLayoutEffect(() => {
    if (active) return;
    keepOpen.current = false;
    inputRef.current?.blur();
  }, [active]);

  useImperativeHandle(ref, () => ({
    closeKeyboard() {
      if (!keyboardVisible) return false;
      keepOpen.current = false;
      inputRef.current?.blur();
      return true;
    },
  }));

  // The view needs the real keyboard state, because a shorter screen can also be split-screen.
  useEffect(() => {
    if (active) onCommand({ type: "keyboard", open: keyboardVisible });
  }, [active, keyboardVisible, keyboardSession]);

  // Ctrl stays held until it is tapped again, like the Keys panel's modifiers on the screen.
  function toggleControl() {
    control.current = !control.current;
    setControlHeld(control.current);
  }

  function send(changes: { backspaces: number; text: string }) {
    if (!active) return;
    for (const command of commandsForKeyboardChange(changes, control.current)) onCommand(command);
  }

  function onChangeText(next: string) {
    const changes = computerKeyboardChanges(handled.current, next);
    handled.current = next;
    if (changes.backspaces > 0) {
      deletedAt.current = backspacePressed.current ? null : Date.now();
    }
    backspacePressed.current = false;
    // A clipboard strip or dictation can insert whole commands. Typed, each line would run.
    if (isMultiLineInsert(changes.text)) {
      if (active) pasteText(changes.text, changes.backspaces);
      return;
    }
    send(changes);
  }

  /** `replaced` is what the input method rewrote. It goes only if the text really goes in. */
  function pasteText(text: string, replaced = 0) {
    const plan = computerPastePlan(text, pasteSupport === true);
    if (plan.kind === "refuse") {
      Alert.alert(t`This text can't be pasted here`);
      return;
    }
    if (replaced > 0) onCommand({ type: "backspace", count: replaced });
    onCommand(
      plan.kind === "paste"
        ? { type: "paste", text: plan.text }
        : { type: "text", text: plan.text },
    );
  }

  async function pasteFromClipboard() {
    if (!active) return;
    let text = "";
    try {
      text = await Clipboard.getStringAsync();
    } catch {
      // A denied read is the same to the person as nothing to paste.
    }
    if (text) pasteText(text);
    else Alert.alert(t`Nothing to paste`);
  }

  // An empty field reports no change for Backspace, so its key press is the only signal there.
  // With text, the change carries the deletion, whichever of the two arrives first.
  function onKeyPress(key: string) {
    if (!active || key !== "Backspace") return;
    const deleted = deletedAt.current;
    deletedAt.current = null;
    if (deleted !== null && Date.now() - deleted < DELETE_KEY_PRESS_MS) return;
    if (handled.current) {
      backspacePressed.current = true;
      return;
    }
    send({ backspaces: 1, text: "" });
  }

  // Edits only count at the end, where the remote caret is, so a caret moved by holding Space
  // goes straight back there. A selection reported before its own change asks for the old end;
  // the field drops that request as out of date, and the change still sends.
  function onSelectionChange(start: number, end: number) {
    const length = handled.current.length;
    if (start < length || end < length) inputRef.current?.setSelection(length, length);
  }

  function onBlur() {
    if (keepOpen.current) {
      inputRef.current?.focus();
      return;
    }
    setOpen(false);
  }

  function toggle() {
    if (!active) return;
    if (open) {
      keepOpen.current = false;
      inputRef.current?.blur();
      return;
    }
    keepOpen.current = true;
    inputRef.current?.focus();
  }

  function press(name: ComputerKeyName) {
    if (!active) return;
    onCommand(control.current ? { type: "key", name, control: true } : { type: "key", name });
  }

  const keys: Array<{ name: ComputerKeyName; label: string; accessibilityLabel: string }> = [
    { name: "Escape", label: "Esc", accessibilityLabel: t`Escape` },
    { name: "Tab", label: "Tab", accessibilityLabel: t`Tab` },
    { name: "ArrowLeft", label: "←", accessibilityLabel: t`Left` },
    { name: "ArrowDown", label: "↓", accessibilityLabel: t`Down` },
    { name: "ArrowUp", label: "↑", accessibilityLabel: t`Up` },
    { name: "ArrowRight", label: "→", accessibilityLabel: t`Right` },
  ];

  return (
    <View
      style={[
        styles.bar,
        {
          borderTopColor: tokens.border,
          backgroundColor: tokens.background,
          paddingBottom: keyboardVisible ? 8 : Math.max(insets.bottom, 8),
        },
      ]}
    >
      <TextInput
        ref={inputRef}
        onChangeText={onChangeText}
        onKeyPress={(event) => onKeyPress(event.nativeEvent.key)}
        onSelectionChange={(event) =>
          onSelectionChange(event.nativeEvent.selection.start, event.nativeEvent.selection.end)
        }
        onFocus={() => setOpen(true)}
        onBlur={onBlur}
        onSubmitEditing={() => press("Return")}
        submitBehavior="submit"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        // Landscape IMEs otherwise take the whole screen with an extract field, hiding
        // the desktop being typed into.
        disableFullscreenUI
        keyboardAppearance={appearance}
        accessibilityLabel={t`Computer keyboard`}
        style={styles.input}
      />
      <View style={styles.actions}>
        <NativeActionButton
          accessibilityLabel={t`Paste`}
          icon={{ ios: "doc.on.clipboard", android: "clipboard-outline" }}
          size="compact"
          prominence="secondary"
          fill
          disabled={pasteSupport === null}
          onPress={() => void pasteFromClipboard()}
          style={styles.key}
        />
        <NativeActionButton
          accessibilityLabel={open ? t`Hide keyboard` : t`Show keyboard`}
          icon={{ ios: "keyboard", android: "keypad-outline" }}
          size="compact"
          prominence="secondary"
          fill
          selected={open}
          onPress={toggle}
          style={styles.key}
        />
        {keys.slice(0, 2).map((key) => (
          <NativeActionButton
            key={key.name}
            label={key.label}
            accessibilityLabel={key.accessibilityLabel}
            size="compact"
            prominence="secondary"
            fill
            onPress={() => press(key.name)}
            style={styles.key}
          />
        ))}
        <NativeActionButton
          label="Ctrl"
          accessibilityLabel={t`Control`}
          size="compact"
          prominence="secondary"
          fill
          selected={controlHeld}
          onPress={toggleControl}
          style={styles.key}
        />
      </View>
      <View style={styles.arrows}>
        {keys.slice(2).map((key) => (
          <NativeActionButton
            key={key.name}
            label={key.label}
            accessibilityLabel={key.accessibilityLabel}
            size="compact"
            prominence="secondary"
            fill
            onPress={() => press(key.name)}
            style={styles.key}
          />
        ))}
      </View>
    </View>
  );
}

const KEY_SIZE = 44;
const KEY_GAP = 4;
// Each group's narrowest width. Together they fit a landscape phone; on a portrait one, they wrap.
const rowWidth = (controls: number) => controls * KEY_SIZE + (controls - 1) * KEY_GAP;

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: KEY_GAP,
    borderTopWidth: 1,
    paddingHorizontal: 8,
    paddingTop: 8,
  },
  input: {
    position: "absolute",
    width: 1,
    height: 1,
    opacity: 0.02,
    bottom: 0,
    left: 0,
  },
  actions: { flexDirection: "row", gap: KEY_GAP, flexGrow: 1, flexBasis: rowWidth(5) },
  arrows: { flexDirection: "row", gap: KEY_GAP, flexGrow: 1, flexBasis: rowWidth(4) },
  key: { flexGrow: 1, flexBasis: KEY_SIZE, minWidth: KEY_SIZE, minHeight: KEY_SIZE },
});
