import AVFoundation
import WebRTC
import ExpoModulesCore

/// Hands the "Start Voice Chat" Shortcuts action to the chat screen. The request lives in the app's
/// own storage, so a link can open a chat but never its microphone.
public class RakazoVoiceChatModule: Module {
  private static let key = "rakazo.pending_voice_chat"
  private static let maxAge: TimeInterval = 30
  private let audioQueue = DispatchQueue(label: "rakazo.live-call-audio", qos: .userInitiated)
  private var observer: NSObjectProtocol?
  private var interruptionObserver: NSObjectProtocol?
  private var liveCallId: String?
  private var interruptedCallId: String?

  public func definition() -> ModuleDefinition {
    Name("RakazoVoiceChat")
    Events("onPendingVoiceChat", "onLiveCallInterrupted")

    OnStartObserving {
      self.observer = NotificationCenter.default.addObserver(
        forName: Notification.Name("RakazoPendingVoiceChat"), object: nil, queue: .main
      ) { [weak self] _ in
        self?.sendEvent("onPendingVoiceChat", [:])
      }
      self.interruptionObserver = NotificationCenter.default.addObserver(
        forName: AVAudioSession.interruptionNotification, object: nil, queue: nil
      ) { [weak self] notification in
        guard let self,
          let rawType = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          rawType == AVAudioSession.InterruptionType.began.rawValue
        else { return }
        self.audioQueue.async {
          guard let callId = self.liveCallId else { return }
          // Stop capture without waiting for the UI or background-suspended JS.
          self.interruptedCallId = callId
          RTCAudioSession.sharedInstance().isAudioEnabled = false
          self.sendEvent("onLiveCallInterrupted", ["callId": callId])
        }
      }
      // Covers a request posted while the observer was being set up.
      if UserDefaults.standard.dictionary(forKey: Self.key) != nil {
        self.sendEvent("onPendingVoiceChat", [:])
      }
    }

    OnStopObserving {
      if let observer = self.observer { NotificationCenter.default.removeObserver(observer) }
      self.observer = nil
      if let observer = self.interruptionObserver { NotificationCenter.default.removeObserver(observer) }
      self.interruptionObserver = nil
    }

    AsyncFunction("startLiveCallAudio") { (callId: String) in
      guard self.interruptedCallId != callId else {
        throw NSError(domain: "RakazoVoiceChat", code: 1,
          userInfo: [NSLocalizedDescriptionKey: "The call was interrupted."])
      }
      self.interruptedCallId = nil
      self.liveCallId = callId
      let rtc = RTCAudioSession.sharedInstance()
      rtc.useManualAudio = true
      try self.configureLiveCallAudio()
      rtc.isAudioEnabled = true
    }.runOnQueue(audioQueue)

    AsyncFunction("routeLiveCallAudio") { (callId: String) in
      guard self.liveCallId == callId, self.interruptedCallId != callId else { return }
      try self.configureLiveCallAudio()
    }.runOnQueue(audioQueue)

    AsyncFunction("stopLiveCallAudio") { (callId: String) in
      guard self.liveCallId == callId else { return }
      self.liveCallId = nil
      let rtc = RTCAudioSession.sharedInstance()
      rtc.isAudioEnabled = false
      try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }.runOnQueue(audioQueue)

    /// True once, for the bot the action asked to call, while the request is fresh.
    Function("takePendingVoiceChat") { (botId: String) -> Bool in
      let defaults = UserDefaults.standard
      guard let request = defaults.dictionary(forKey: Self.key) as? [String: String],
        request["botId"] == botId
      else { return false }
      defaults.removeObject(forKey: Self.key)
      guard let at = request["at"].flatMap(Double.init) else { return false }
      return Date().timeIntervalSince1970 - at <= Self.maxAge
    }
  }
  private func configureLiveCallAudio() throws {
    var options: AVAudioSession.CategoryOptions = [.defaultToSpeaker]
#if compiler(>=6.2)
    if #available(iOS 26.0, *) {
      options.insert(.allowBluetoothHFP)
    } else {
      options.insert(.allowBluetooth)
    }
#else
    options.insert(.allowBluetooth)
#endif
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.playAndRecord, mode: .voiceChat, options: options)
    try session.setActive(true)
  }

}
