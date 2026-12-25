import AlarmKit
import AppIntents
import SwiftUI
import WidgetKit

/// Matches the type of the same name in RakazoAlarmsModule.swift, which starts the timer.
@available(iOS 26.1, *)
struct RakazoAlarmMetadata: AlarmMetadata {}

/// A timer a bot started, counting down on the Lock Screen and in the Dynamic Island. iOS shows
/// its own alert when the time is up.
@available(iOS 26.1, *)
struct TimerLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: AlarmAttributes<RakazoAlarmMetadata>.self) { context in
      card(context)
        .padding(16)
        .activityBackgroundTint(Color(white: 0.12))
        .activitySystemActionForegroundColor(.white)
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.bottom) { card(context) }
      } compactLeading: {
        appMark(size: 22).padding(.leading, 2)
      } compactTrailing: {
        remaining(context.state).font(.system(size: 13, weight: .semibold)).frame(maxWidth: 56)
      } minimal: {
        Image(systemName: "timer").font(.system(size: 13, weight: .bold))
      }
    }
  }

  private func card(
    _ context: ActivityViewContext<AlarmAttributes<RakazoAlarmMetadata>>
  ) -> some View {
    HStack(spacing: 14) {
      appMark(size: 44)
      VStack(alignment: .leading, spacing: 4) {
        Text(context.attributes.presentation.alert.title).lineLimit(1).privacySensitive()
          .font(.system(size: 15)).foregroundStyle(Color.muted)
        remaining(context.state).font(.system(size: 28, weight: .semibold))
          .foregroundStyle(.white)
      }
      Spacer(minLength: 8)
      Button(intent: CancelTimerIntent(timer: context.state.alarmID)) {
        Text("Cancel").font(.system(size: 15, weight: .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 16).frame(height: 44)
          .background(.white.opacity(0.14), in: Capsule())
      }
      .buttonStyle(.plain)
    }
  }

  @ViewBuilder
  private func remaining(_ state: AlarmPresentationState) -> some View {
    if case .countdown(let countdown) = state.mode {
      Text(timerInterval: countdown.startDate...countdown.fireDate, countsDown: true)
        .monospacedDigit()
    }
  }
}
