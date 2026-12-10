import AppIntents
import SwiftUI
import WidgetKit

/// The app runs the control's toggle and opens itself, so these copies never start or end a call.
/// They stand in for the app's, which read the keychain and open the chat through UIKit.
@MainActor
func startControlVoiceChat(_ bot: WidgetBotEntity?) async throws {}

@MainActor
func endControlVoiceChat() {}

/// A voice chat with a bot, one press from Control Center, the Lock Screen or the Action button;
/// a second press hangs up. The call starts in the app, as Start Voice Chat does.
@available(iOS 18.0, *)
struct TalkToBotControl: ControlWidget {
  static let kind = "com.rakazo.control.talk-to-bot"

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
      Value(talking: VoiceChatFlag.active, bot: configuration.bot)
    }
  }
}
