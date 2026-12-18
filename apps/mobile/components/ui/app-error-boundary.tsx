import { t } from "@lingui/core/macro";
import * as SplashScreen from "expo-splash-screen";
import type { ReactNode } from "react";
import { Component } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import {
  applyAvailableUpdate,
  canReloadForRecovery,
  reloadAppForRecovery,
} from "../../lib/api/client-update";
import { mobileTokens } from "../../lib/appearance/appearance";
import { reportMobileError } from "../../lib/platform/monitoring";
import { completeMobileStartup } from "../../lib/platform/startup";

type Props = { children: ReactNode };
type State = { failed: boolean; retrying: boolean };

/** Keep a render failure from becoming a blank release screen. */
export class AppErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false, retrying: false };
  private unmounted = false;
  private retrying = false;

  static getDerivedStateFromError(): State {
    return { failed: true, retrying: false };
  }

  override componentDidMount() {
    this.unmounted = false;
  }

  override componentWillUnmount() {
    this.unmounted = true;
  }

  override componentDidCatch(error: Error) {
    this.retrying = false;
    reportMobileError(error, "react.render");
    void SplashScreen.hideAsync()
      .then(completeMobileStartup)
      .catch(() => undefined);
    // Catching a launch crash prevents expo-updates' own rollback, so pull any fix automatically.
    void applyAvailableUpdate(() => !this.unmounted && this.state.failed);
  }

  private readonly retry = () => {
    if (this.retrying) return;
    if (!canReloadForRecovery()) {
      this.setState({ failed: false, retrying: false });
      return;
    }
    this.retrying = true;
    this.setState({ retrying: true });
    void reloadAppForRecovery().then((reloaded) => {
      if (reloaded) return;
      this.retrying = false;
      if (!this.unmounted) this.setState({ failed: false, retrying: false });
    });
  };

  override render() {
    if (!this.state.failed) return this.props.children;
    const tokens = mobileTokens();
    const { retrying } = this.state;
    return (
      <View style={[styles.screen, { backgroundColor: tokens.background }]}>
        <Text accessibilityRole="header" style={[styles.title, { color: tokens.foreground }]}>
          {t`Could not load`}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t`Try again`}
          accessibilityState={{ busy: retrying, disabled: retrying }}
          disabled={retrying}
          onPress={this.retry}
          style={({ pressed }) => [
            styles.action,
            { backgroundColor: tokens.primary, opacity: pressed || retrying ? 0.7 : 1 },
          ]}
        >
          {retrying ? (
            <ActivityIndicator color={tokens.primaryForeground} size="small" />
          ) : (
            <Text style={[styles.actionText, { color: tokens.primaryForeground }]}>
              {t`Try again`}
            </Text>
          )}
        </Pressable>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  screen: { flex: 1, alignItems: "center", justifyContent: "center", gap: 18, padding: 28 },
  title: { fontSize: 18, fontWeight: "600", textAlign: "center" },
  action: {
    borderRadius: 12,
    paddingHorizontal: 20,
    paddingVertical: 12,
    minWidth: 112,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  actionText: { fontSize: 15, fontWeight: "600" },
});
