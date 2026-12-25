import { StyleSheet, View } from "react-native";
import { waveformBarHeight } from "../../lib/meetings/waveform";
import { useMobileTokens } from "../../lib/native/native";

const TRACK_HEIGHT = 80;
const BAR_WIDTH = 3;
const BAR_GAP = 3;
const MIN_BAR_HEIGHT = 3;
const MAX_BAR_HEIGHT = 68;

/** Live Voice Memos-style waveform driven solely by real native microphone levels. */
export function LiveWaveform({ levels, active }: { levels: readonly number[]; active: boolean }) {
  const tokens = useMobileTokens();
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.container}
    >
      <View style={[styles.baseline, { backgroundColor: tokens.border }]} />
      <View style={styles.bars}>
        {levels.map((level, index) => {
          const height = active
            ? waveformBarHeight(level, MIN_BAR_HEIGHT, MAX_BAR_HEIGHT)
            : MIN_BAR_HEIGHT;
          const voiced = active && level > 0;
          return (
            <View
              key={index}
              style={[
                styles.bar,
                {
                  height,
                  backgroundColor: voiced ? tokens.foreground : tokens.border,
                },
              ]}
            />
          );
        })}
      </View>
      {active ? (
        <View style={[styles.playhead, { backgroundColor: tokens.destructiveFill }]} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: "100%",
    height: TRACK_HEIGHT,
    justifyContent: "center",
    overflow: "hidden",
    position: "relative",
  },
  baseline: {
    position: "absolute",
    left: 0,
    right: 0,
    height: StyleSheet.hairlineWidth,
  },
  bars: {
    position: "absolute",
    right: 6,
    top: 0,
    bottom: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: BAR_GAP,
  },
  bar: {
    width: BAR_WIDTH,
    borderRadius: BAR_WIDTH / 2,
  },
  playhead: {
    position: "absolute",
    right: 0,
    top: 6,
    bottom: 6,
    width: 2,
    borderRadius: 1,
  },
});
