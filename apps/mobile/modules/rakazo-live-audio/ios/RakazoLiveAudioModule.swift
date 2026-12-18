import AVFoundation
import ExpoModulesCore
import UIKit

/// Full-duplex 24 kHz mono PCM16 capture and playback with hardware voice processing (AEC/AGC/NS).
///
/// The system stops the audio engine when another call, Siri or an alarm takes the sound, and when
/// headphones or a car connect. The module starts it again, and reports `onFailed` when it cannot,
/// so a call never goes on in silence.
public class RakazoLiveAudioModule: Module {
  /// Waits before each new try to start the engine: a route takes a moment to settle.
  private static let restartDelays: [TimeInterval] = [0.2, 0.5, 1, 2]
  /// The microphone delivers about 20 times a second, so this long without it means it is dead.
  private static let silentMicrophoneLimit: TimeInterval = 3

  private let queue = DispatchQueue(label: "com.rakazo.liveaudio")
  private lazy var meeting = MeetingRecorder(queue: queue)
  private let muteLock = NSLock()
  private var muted = false
  private var muteGeneration: UInt64 = 0

  // Everything below is touched on `queue` only.
  private var sampleRate = 24_000.0
  private var engine: AVAudioEngine?
  private var player: LiveSpeechPlayer?
  private var converter: AVAudioConverter?
  private var captureFormat: AVAudioFormat?
  private var running = false
  private var interrupted = false
  private var capturedAt: TimeInterval = 0
  private var watchdog: DispatchSourceTimer?
  private var observers: [NSObjectProtocol] = []
  /// Bumped by each restart and stop, so an older planned try does nothing.
  private var restart = 0
  private var backgroundTask = UIBackgroundTaskIdentifier.invalid

  public func definition() -> ModuleDefinition {
    Name("RakazoLiveAudio")
    Constant("supportsTurnTiming") { true }
    Events("onAudio", "onPlaybackStarted", "onPlaybackDrained", "onFailed", "onMeetingBlock", "onMeetingError")

    OnCreate {
      self.meeting.onBlock = { [weak self] uri, index in
        self?.sendEvent("onMeetingBlock", ["uri": uri, "index": index])
      }
      self.meeting.onError = { [weak self] uri in
        self?.sendEvent("onMeetingError", ["uri": uri])
      }
    }

    AsyncFunction("prepareMeetingStorage") {
      try MeetingWriter.prepareStorage()
    }

    AsyncFunction("startMeeting") { (uri: String, sampleRate: Double) in
      try self.queue.sync {
        if self.running { throw CocoaError(.fileWriteFileExists) }
        try self.meeting.start(uri: uri, sampleRate: sampleRate)
      }
    }

    AsyncFunction("stopMeeting") { (uri: String) in
      try self.queue.sync { try self.meeting.stop(uri: uri) }
    }

    AsyncFunction("start") { (sampleRate: Double) in
      try self.queue.sync { try self.start(sampleRate: sampleRate) }
    }

    Function("play") { (base64: String) in
      self.queue.async {
        guard self.running, let data = Data(base64Encoded: base64) else { return }
        self.player?.enqueue(data)
      }
    }

    Function("flush") {
      self.queue.async { self.player?.flush() }
    }

    Function("setMuted") { (muted: Bool) in
      self.muteLock.withLock {
        self.muted = muted
        self.muteGeneration &+= 1
      }
    }

    AsyncFunction("stop") {
      self.queue.sync { self.stop() }
    }

    OnDestroy {
      self.queue.sync {
        self.meeting.interrupt()
        self.stop()
      }
    }
  }

  private func start(sampleRate: Double) throws {
    meeting.interrupt()
    stop()
    guard
      let playbackFormat = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
      let captureFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: sampleRate, channels: 1, interleaved: true)
    else { throw LiveAudioError.unsupportedFormat }
    self.sampleRate = sampleRate
    self.captureFormat = captureFormat
    let player = LiveSpeechPlayer(format: playbackFormat, queue: queue)
    player.onStarted = { [weak self] in self?.sendEvent("onPlaybackStarted", [:]) }
    player.onDrained = { [weak self] in self?.sendEvent("onPlaybackDrained", [:]) }
    self.player = player
    running = true
    // Let other native modules (the CallKit swipe-away teardown in rakazo-notifications) know
    // the engine owns the audio session right now.
    NotificationCenter.default.post(name: .rakazoLiveAudioEngineState, object: nil,
      userInfo: ["running": true])
    // Voice processing can change the route and stop the engine as soon as it has started.
    observe()
    do {
      try startEngine()
    } catch {
      stop()
      throw error
    }
    watchMicrophone()
  }

  private func stop() {
    guard running else { return }
    running = false
    NotificationCenter.default.post(name: .rakazoLiveAudioEngineState, object: nil,
      userInfo: ["running": false])
    interrupted = false
    restart &+= 1
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    watchdog?.cancel()
    watchdog = nil
    player?.flush()
    discardEngine()
    player = nil
    converter = nil
    captureFormat = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    endBackgroundTask()
  }

  // MARK: Engine

  /// Activates the session and starts the engine, the same one when it is still there.
  private func startEngine() throws {
    guard let player, let captureFormat else { return }
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(
      .playAndRecord,
      mode: .voiceChat,
      options: [.defaultToSpeaker, .allowBluetoothHFP, .allowBluetoothA2DP]
    )
    try session.setPreferredSampleRate(sampleRate)
    try session.setPreferredIOBufferDuration(0.02)
    // A ringing phone or an alert leaves the call alone until it is answered.
    try? session.setPrefersNoInterruptionsFromSystemAlerts(true)
    try session.setActive(true)

    let engine = self.engine ?? AVAudioEngine()
    if self.engine == nil {
      self.engine = engine
      // Without it the bot hears itself on the speaker and interrupts its own replies.
      try engine.inputNode.setVoiceProcessingEnabled(true)
      engine.attach(player.node)
      engine.connect(player.node, to: engine.mainMixerNode, format: player.format)
    }

    // Another microphone can have another format, so the tap follows the one in use now.
    let inputFormat = engine.inputNode.outputFormat(forBus: 0)
    guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
      throw LiveAudioError.noMicrophone
    }
    guard let converter = AVAudioConverter(from: inputFormat, to: captureFormat) else {
      throw LiveAudioError.unsupportedFormat
    }
    self.converter = converter
    engine.inputNode.removeTap(onBus: 0)
    engine.inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) {
      [weak self] buffer, _ in
      self?.captured(buffer, with: converter)
    }
    engine.prepare()
    try engine.start()
    capturedAt = ProcessInfo.processInfo.systemUptime
    player.engineStarted()
  }

  private func discardEngine() {
    guard let engine else { return }
    engine.inputNode.removeTap(onBus: 0)
    player?.engineStopped()
    engine.stop()
    if let node = player?.node, node.engine === engine { engine.detach(node) }
    self.engine = nil
  }

  /// Starts the engine again after the system stopped it; `rebuild` when the old one is of no use.
  private func restartEngine(rebuild: Bool = false) {
    restart &+= 1
    player?.engineStopped()
    engine?.stop()
    if rebuild { discardEngine() }
    tryToStart(attempt: 0, of: restart)
  }

  private func tryToStart(attempt: Int, of planned: Int) {
    guard running, restart == planned else { return }
    do {
      try startEngine()
      setInterrupted(false)
    } catch {
      guard attempt < Self.restartDelays.count else { return fail() }
      if attempt > 0 { discardEngine() }
      queue.asyncAfter(deadline: .now() + Self.restartDelays[attempt]) { [weak self] in
        self?.tryToStart(attempt: attempt + 1, of: planned)
      }
    }
  }

  private func fail() {
    stop()
    sendEvent("onFailed", [:])
  }

  // MARK: What the system does to a call

  private func observe() {
    let center = NotificationCenter.default
    func on(_ name: Notification.Name, _ handle: @escaping (RakazoLiveAudioModule, Notification) -> Void) {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
          // The engine must not be touched inside its own notification.
          self?.queue.async {
            guard let self, self.running else { return }
            handle(self, note)
          }
        })
    }
    on(AVAudioSession.interruptionNotification) { module, note in
      let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
        .flatMap(AVAudioSession.InterruptionType.init)
      if type == .began { module.interruptionBegan() } else { module.restartEngine() }
    }
    on(.AVAudioEngineConfigurationChange) { module, note in
      guard note.object as? AVAudioEngine === module.engine, module.engine?.isRunning == false,
        !module.interrupted
      else { return }
      module.restartEngine()
    }
    on(AVAudioSession.mediaServicesWereResetNotification) { module, _ in
      module.restartEngine(rebuild: true)
    }
    // The end of an interruption is not always announced.
    on(UIApplication.didBecomeActiveNotification) { module, _ in
      if module.interrupted { module.restartEngine() }
    }
  }

  private func interruptionBegan() {
    restart &+= 1
    player?.engineStopped()
    engine?.stop()
    setInterrupted(true)
  }

  private func setInterrupted(_ now: Bool) {
    guard interrupted != now else { return }
    interrupted = now
    if now { beginBackgroundTask() } else { endBackgroundTask() }
  }

  /// An app without sound is suspended in the background, and its call would hang there. This keeps
  /// it running through a short interruption and ends the call in time when that lasts longer.
  private func beginBackgroundTask() {
    endBackgroundTask()
    guard let callPlayer = player else { return }
    backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "live-call") { [weak self] in
      self?.queue.async {
        guard let self, self.interrupted, self.player === callPlayer else { return }
        self.sendEvent("onFailed", [:])
        // `stop` gives the time back once the call has said goodbye to the server.
        self.queue.asyncAfter(deadline: .now() + 2) { [weak self] in
          guard let self, self.player === callPlayer else { return }
          self.stop()
        }
      }
    }
  }

  private func endBackgroundTask() {
    guard backgroundTask != .invalid else { return }
    UIApplication.shared.endBackgroundTask(backgroundTask)
    backgroundTask = .invalid
  }

  private func watchMicrophone() {
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + 1, repeating: 1)
    timer.setEventHandler { [weak self] in
      guard let self, self.running, !self.interrupted else { return }
      let silent = ProcessInfo.processInfo.systemUptime - self.capturedAt
      if silent > Self.silentMicrophoneLimit {
        // Counted again from here, so a restart under way is left to finish.
        self.capturedAt = ProcessInfo.processInfo.systemUptime + 4
        self.restartEngine()
      }
    }
    timer.resume()
    watchdog = timer
  }

  // MARK: Microphone

  /// Runs on the audio thread. Sound captured before a mute is dropped even when it arrives later.
  private func captured(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter) {
    let (wasMuted, generation) = muteLock.withLock { (muted, muteGeneration) }
    queue.async { [weak self] in
      guard let self, self.running else { return }
      self.capturedAt = ProcessInfo.processInfo.systemUptime
      let unmuted = self.muteLock.withLock { !self.muted && self.muteGeneration == generation }
      guard !wasMuted, unmuted else {
        self.player?.restoreVolume()
        // The call beats with the microphone, since timers slow down on a locked phone.
        self.sendEvent("onAudio", ["base64": ""])
        return
      }
      guard self.converter === converter, let data = pcm16(from: buffer, with: converter)
      else { return }
      let activity = self.player?.microphone(data, at: self.capturedAt)
      var event: [String: Any] = [
        "base64": data.base64EncodedString(), "voiced": activity?.voiced ?? false,
      ]
      if let delay = activity?.duckedMs { event["duckedMs"] = delay }
      self.sendEvent("onAudio", event)
    }
  }
}

/// The samples of a captured buffer in the converter's format.
func pcm16(from buffer: AVAudioPCMBuffer, with converter: AVAudioConverter) -> Data? {
  let ratio = converter.outputFormat.sampleRate / converter.inputFormat.sampleRate
  let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio) + 16)
  guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity)
  else { return nil }
  var consumed = false
  var error: NSError?
  let status = converter.convert(to: output, error: &error) { _, inputStatus in
    if consumed {
      inputStatus.pointee = .noDataNow
      return nil
    }
    consumed = true
    inputStatus.pointee = .haveData
    return buffer
  }
  guard status != .error, error == nil, output.frameLength > 0,
    let samples = output.int16ChannelData?[0]
  else { return nil }
  return Data(bytes: samples, count: Int(output.frameLength) * MemoryLayout<Int16>.size)
}

enum LiveAudioError: LocalizedError {
  case unsupportedFormat, noMicrophone

  var errorDescription: String? {
    switch self {
    case .unsupportedFormat: "Could not create PCM audio formats."
    case .noMicrophone: "Audio input device is unavailable."
    }
  }
}

/// Engine state changes of the full-duplex live audio engine, posted with `["running": Bool]`.
/// The raw name is kept in sync with the observer in
/// `modules/rakazo-notifications/ios/RakazoIncomingCalls.swift`; the two are separate Expo
/// modules, so that file cannot import this extension.
extension Notification.Name {
  static let rakazoLiveAudioEngineState = Notification.Name("RakazoLiveAudioEngineState")
}
