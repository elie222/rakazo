import AppIntents
import SwiftUI
import WidgetKit

/// OpenControlVoiceChatIntent sets `openAppWhenRun = true`, so iOS runs it in the app target.
@MainActor
func openControlVoiceChat(_ bot: WidgetBotEntity?) async throws {
  throw ControlVoiceChatError.unavailable
}

/// A voice chat with a bot, one press from Control Center, the Lock Screen or the Action button;
/// a second press hangs up. The call starts in the app, as Start Voice Chat does.
@available(iOS 18.2, *)
struct TalkToBotControl: ControlWidget {
  static let kind = VoiceChatRequest.talkToBotKind

  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(kind: Self.kind, provider: Provider()) { value in
      ControlWidgetToggle(isOn: value.talking, action: TalkToBotControlIntent(bot: value.bot)) {
        Text(value.bot?.name ?? String(localized: "Talk to Bot"))
      } valueLabel: { talking in
        Label(
          talking ? String(localized: "Hang Up") : String(localized: "Talk"),
          systemImage: talking ? "phone.down.fill" : "waveform")
      }
    }
    .displayName("Talk to Bot")
    .description("Start a voice chat with a bot, or hang up.")
  }

  struct Value {
    let talking: Bool
    let bot: WidgetBotEntity?
  }

  struct Provider: AppIntentControlValueProvider {
    func previewValue(configuration: TalkToBotConfiguration) -> Value {
      Value(talking: false, bot: configuration.bot)
    }

    func currentValue(configuration: TalkToBotConfiguration) async throws -> Value {
      BotsSnapshot.remember(configuration.bot.map { [$0] })
      return Value(talking: VoiceChatFlag.active, bot: configuration.bot)
    }
  }
}
