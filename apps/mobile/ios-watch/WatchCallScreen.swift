import SwiftUI
import WatchKit

/// The one screen of a live call: who is on it, how it goes, mute and hang up.
struct WatchCallScreen: View {
  let call: WatchCall
  /// What the bot waits for, when the iPhone is near to say so.
  let request: WatchMessage?
  let review: (WatchMessage) -> Void
  let retry: () -> Void
  let close: () -> Void

  var body: some View {
    if case .failed(let failure) = call.ending {
      ScrollView {
        VStack(spacing: 12) {
          Text(failure.label).multilineTextAlignment(.center)
          if failure != .microphone { Button("Try Again", systemImage: "waveform", action: retry) }
          Button("Close", action: close)
        }
      }
    } else {
      VStack(spacing: 4) {
        Button(action: call.interrupt) {
          VStack(spacing: 6) {
            WatchAvatar(bot: call.bot, size: request == nil ? 64 : 32)
            Text(call.bot.name).font(.headline).lineLimit(1)
            HStack(spacing: 6) {
              if connecting && hearing { Text("Connecting…") }
              Text(status).contentTransition(.opacity)
            }
            .font(.footnote).foregroundStyle(.secondary).lineLimit(1)
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .allowsHitTesting(call.tapInterrupts)
        .watchPrimaryAction(call.tapInterrupts)
        .overlay(alignment: .topTrailing) {
          WatchVolume(call: call)
            // Between the clock and a long name, when a request leaves little room.
            .offset(y: -3)
        }
        if let request, let prompt = request.prompt {
          Button(prompt.kind == .phone ? "Continue on iPhone" : prompt.title) { review(request) }
            .lineLimit(2)
        }
        HStack(spacing: 24) {
          Button { call.muted.toggle() } label: {
            icon(call.muted ? "Unmute" : "Mute", call.muted ? "mic.slash.fill" : "mic.fill")
          }
          .tint(call.muted ? .white : nil)
          .foregroundStyle(call.muted ? .black : .white)
          Button(role: .destructive, action: call.hangUp) { icon("Hang up", "phone.down.fill") }
            .tint(.red)
        }
        .labelStyle(.iconOnly)
        .buttonStyle(.borderedProminent)
        .buttonBorderShape(.circle)
        .fixedSize()
      }
    }
  }

  private func icon(_ name: LocalizedStringKey, _ symbol: String) -> some View {
    Label(name, systemImage: symbol).frame(width: 28, height: 28)
  }

  private var connecting: Bool { call.phase == .connecting && !call.away }
  /// The caller can already speak, and it goes out once the call connects.
  private var hearing: Bool { call.hearing && !call.muted }

  private var status: LocalizedStringKey {
    if call.away { return "Reconnecting…" }
    switch call.phase {
    case .connecting: return hearing ? "Listening" : "Connecting…"
    case .listening: return call.muted ? "Muted" : "Listening"
    case .thinking: return "Thinking"
    case .speaking: return call.onlyTapInterrupts ? "Tap to interrupt" : "Speaking"
    }
  }
}

/// Turns the bot up and down with the Digital Crown, and shows the level only meanwhile.
private struct WatchVolume: View {
  @Bindable var call: WatchCall
  @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
  @FocusState private var focused: Bool
  @State private var turning = false

  var body: some View {
    Gauge(value: call.volume.level) {
      Text("Volume")
    } currentValueLabel: {
      Image(systemName: "speaker.wave.3.fill", variableValue: call.volume.level)
    }
    .gaugeStyle(.accessoryCircularCapacity)
    .tint(.white)
    // VoiceOver finds only what is visible.
    .opacity(turning || voiceOver ? 1 : 0)
    .animation(turning ? .default : .default.delay(1), value: turning)
    .accessibilityAdjustableAction { direction in
      call.volume.level += direction == .increment ? WatchCallVolume.step : -WatchCallVolume.step
    }
    .focusable()
    .focused($focused)
    .digitalCrownRotation(
      detent: $call.volume.level, from: WatchCallVolume.levels.lowerBound,
      through: WatchCallVolume.levels.upperBound, by: WatchCallVolume.step, sensitivity: .low,
      onChange: { _ in turning = true }, onIdle: { turning = false }
    )
    // The crown's own green bar would cover this one.
    .scrollIndicators(.hidden)
    .onAppear { focused = true }
  }
}

private extension View {
  /// Lets a double tap of the fingers do what a tap does.
  @ViewBuilder func watchPrimaryAction(_ enabled: Bool) -> some View {
    if #available(watchOS 11, *) {
      handGestureShortcut(.primaryAction, isEnabled: enabled)
    } else {
      self
    }
  }
}

extension WatchCallFailure {
  var label: LocalizedStringKey {
    switch self {
    case .server(let reason): "\(reason)"
    case .access(let failure): failure.label
    case .start: "Couldn’t start the call."
    case .connection: "The connection to the call was lost."
    case .refused: "Open Rakazo on your iPhone, then try again."
    case .sound: "The call ended because its sound was interrupted."
    case .microphone: WatchFailure.microphone.label
    }
  }
}
