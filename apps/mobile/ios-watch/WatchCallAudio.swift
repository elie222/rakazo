import AVFoundation
import OSLog

/// A delayed activation from an ended call must not silence a newer call or recording.
@MainActor
enum WatchAudioSession {
  static weak var owner: AnyObject?

  static func release(_ caller: AnyObject) {
    guard owner == nil || owner === caller else { return }
    owner = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }
}

/// The microphone and the speaker of one live call, both mono PCM16 at 24 kHz.
///
/// watchOS stops the engine when it changes the sound's route, often right after the start, and
/// for a phone call, Siri or an alarm. The engine is started again, and `onFailed` says when that
/// did not work, so a call never goes on in silence.
@MainActor
final class WatchCallAudio {
  private static let rate = 24_000.0
  private static let restartDelays: [Duration] = [.milliseconds(250), .milliseconds(500), .seconds(1), .seconds(2)]
  /// The microphone delivers many times a second, so this long without it means it is dead.
  private static let silentMicrophoneLimit = 3.0
  /// watchOS withdraws a sound app's network after about 35 s unless it activates again.
  private static let activateEvery = 20.0
  /// The end of an interruption is not always announced.
  private static let retryInterruptedEvery = 3.0
  private static let log = Logger(subsystem: "com.rakazo.app", category: "WatchCallAudio")

  var onCapture: ((Data) -> Void)?
  var onDrained: (() -> Void)?
  /// Something else took the sound; `onCapture` goes on once it is back.
  var onInterrupted: (() -> Void)?
  var onGap: ((_ ms: Int, _ lateMs: Int) -> Void)?
  var onFailed: (() -> Void)?

  /// Speech is playing or about to.
  private(set) var playing = false
  /// Of all that plays. The player's own volume is taken: it lowers speech the caller talks over.
  var gain: Float = 1 { didSet { engine?.mainMixerNode.outputVolume = gain } }
  private var engine: AVAudioEngine?
  private var tapFormat: AVAudioFormat?
  private let player: LiveSpeechPlayer
  private var running = false
  private var interrupted = false
  private var interruptedAt = 0.0
  private var awake: DispatchSemaphore?
  private var retry: Task<Void, Never>?
  private var restart = 0
  private var capturedAt = 0.0
  private var activatedAt = 0.0
  private var observers: [NSObjectProtocol] = []
  private var ticker: Task<Void, Never>?

  private var now: Double { ProcessInfo.processInfo.systemUptime }

  init() {
    player = LiveSpeechPlayer(
      format: AVAudioFormat(standardFormatWithSampleRate: Self.rate, channels: 1)!, queue: .main)
    player.onDrained = { [weak self] in
      MainActor.assumeIsolated {
        self?.playing = false
        self?.onDrained?()
      }
    }
    player.onGap = { [weak self] length, late in
      MainActor.assumeIsolated {
        self?.onGap?(Int((length * 1000).rounded()), Int((late * 1000).rounded()))
      }
    }
  }

  /// The speaker would reach the server as the caller's voice: echo cancellation is off.
  var hearsItself: Bool {
    if engine?.inputNode.isVoiceProcessingEnabled == true { return false }
    let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
    return outputs.isEmpty || outputs.contains { $0.portType == .builtInSpeaker }
  }

  /// Must come before the connection: watchOS gives a watch app a socket only while it has sound.
  func start() async throws {
    running = true
    WatchAudioSession.owner = self
    let session = AVAudioSession.sharedInstance()
    // Older versions choose headphones by themselves.
    var options: AVAudioSession.CategoryOptions = []
    if #available(watchOS 11, *) { options = .allowBluetoothHFP }
    try session.setCategory(.playAndRecord, mode: .default, policy: .default, options: options)
    // Recording turns haptics off, and they say how the call goes to someone who is not looking.
    try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
    guard await activate() else { throw Failure.refused }
    // Hung up meanwhile.
    guard running else { return }
    observe()
    try startEngine()
    ticker = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(1))
        self?.check()
      }
    }
  }

  func stop() {
    guard running else { return }
    running = false
    restart += 1
    retry?.cancel()
    ticker?.cancel()
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    flush()
    discardEngine()
    setUninterrupted()
    WatchAudioSession.release(self)
  }

  func play(_ pcm16: Data, afterPauseMs pauseMs: Double?) {
    guard running else { return }
    playing = true
    player.enqueue(pcm16, afterPause: pauseMs.map { $0 / 1000 })
  }

  /// Drops speech that was not heard yet.
  func flush() {
    playing = false
    player.flush()
  }

  /// The app is in front again, which often ends an interruption nobody announced the end of.
  func appBecameActive() {
    if running, interrupted { restartEngine() }
  }

  // MARK: Engine

  private func startEngine() throws {
    let engine = self.engine ?? AVAudioEngine()
    if self.engine == nil {
      self.engine = engine
      // Takes the speaker out of what the microphone hears, so the caller can talk over the bot.
      do { try engine.inputNode.setVoiceProcessingEnabled(true) }
      catch { log("no echo cancellation (code: \((error as NSError).code))") }
      engine.attach(player.node)
      engine.connect(player.node, to: engine.mainMixerNode, format: player.format)
      engine.mainMixerNode.outputVolume = gain
    }
    let input = engine.inputNode.outputFormat(forBus: 0)
    guard input.sampleRate > 0, input.channelCount > 0 else { throw Failure.noMicrophone }
    // Another microphone, as in headphones, can have another format.
    if tapFormat != input {
      engine.inputNode.removeTap(onBus: 0)
      guard let tap = MicrophoneTap(from: input, rate: Self.rate, deliver: { [weak self] data in
        DispatchQueue.main.async { MainActor.assumeIsolated { self?.captured(data) } }
      })
      else { throw Failure.noMicrophone }
      tap.install(on: engine.inputNode)
      tapFormat = input
    }
    engine.prepare()
    try engine.start()
    capturedAt = now
    player.engineStarted()
  }

  private func discardEngine() {
    guard let engine else { return }
    if tapFormat != nil { engine.inputNode.removeTap(onBus: 0) }
    player.engineStopped()
    engine.stop()
    engine.detach(player.node)
    self.engine = nil
    tapFormat = nil
  }

  /// Starts the engine again at once, the same one when it still works: without sound, watchOS
  /// takes the network away.
  private func restartEngine() {
    guard running, retry == nil else { return }
    restart += 1
    let planned = restart
    player.engineStopped()
    engine?.stop()
    if !interrupted, (try? startEngine()) != nil { return log("sound resumed") }
    retry = Task {
      defer { retry = nil }
      for delay in Self.restartDelays {
        discardEngine()
        try? await Task.sleep(for: delay)
        guard running, restart == planned else { return }
        let active = await activate()
        guard running, restart == planned else { return }
        if active, (try? startEngine()) != nil {
          setUninterrupted()
          return log("sound restarted")
        }
        // Something else has the sound; `check` goes on trying.
        if interrupted { return }
      }
      log("sound did not come back")
      onFailed?()
    }
  }

  private func interruptionBegan() {
    log("sound interrupted")
    interrupted = true
    retry?.cancel()
    restart += 1
    interruptedAt = now
    player.engineStopped()
    engine?.stop()
    stayAwake()
    onInterrupted?()
  }

  /// A watch app without sound is suspended once the wrist is down, and its call would hang there.
  /// This keeps it running through a short interruption and ends the call when that lasts longer.
  private func stayAwake() {
    guard awake == nil else { return }
    let done = DispatchSemaphore(value: 0)
    awake = done
    ProcessInfo.processInfo.performExpiringActivity(withReason: "live-call") { [weak self] expired in
      guard expired else { return done.wait() }
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          if self?.interrupted == true { self?.onFailed?() }
          done.signal()
        }
      }
    }
  }

  private func setUninterrupted() {
    interrupted = false
    awake?.signal()
    awake = nil
  }

  private func check() {
    guard running else { return }
    if interrupted {
      if now - interruptedAt >= Self.retryInterruptedEvery {
        interruptedAt = now
        restartEngine()
      }
      return
    }
    if now - capturedAt > Self.silentMicrophoneLimit, retry == nil {
      log("microphone went silent")
      restartEngine()
    } else if now - activatedAt >= Self.activateEvery, retry == nil {
      Task { await activate() }
    }
  }

  /// watchOS sometimes never answers an activation, so nothing waits on it without a limit.
  @discardableResult
  private func activate() async -> Bool {
    guard running, !Task.isCancelled else { return false }
    activatedAt = now
    return await withCheckedContinuation { continuation in
      var answered = false
      let answer: @MainActor (Bool) -> Void = { activated in
        guard !answered else { return }
        answered = true
        continuation.resume(returning: activated)
      }
      Task { @MainActor in
        guard running else { return answer(false) }
        do {
          let active = try await AVAudioSession.sharedInstance().activate(options: [])
          if active, !running { WatchAudioSession.release(self) }
          answer(active && running)
        }
        catch {
          log("sound refused (code: \((error as NSError).code))")
          answer(false)
        }
      }
      Task { @MainActor in
        try? await Task.sleep(for: .seconds(3))
        answer(false)
      }
    }
  }

  private func observe() {
    func on(_ name: Notification.Name, _ handle: @escaping @MainActor (WatchCallAudio, Notification) -> Void) {
      observers.append(
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) {
          [weak self] note in
          // The engine must not be touched inside its own notification.
          DispatchQueue.main.async {
            MainActor.assumeIsolated {
              guard let self, self.running else { return }
              handle(self, note)
            }
          }
        })
    }
    on(AVAudioSession.interruptionNotification) { audio, note in
      let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt)
        .flatMap(AVAudioSession.InterruptionType.init)
      if type == .began { audio.interruptionBegan() } else { audio.restartEngine() }
    }
    on(.AVAudioEngineConfigurationChange) { audio, note in
      guard note.object as? AVAudioEngine === audio.engine, audio.engine?.isRunning == false,
        !audio.interrupted
      else { return }
      audio.restartEngine()
    }
    on(AVAudioSession.mediaServicesWereResetNotification) { audio, _ in
      audio.discardEngine()
      audio.restartEngine()
    }
  }

  private func captured(_ data: Data) {
    guard running else { return }
    capturedAt = now
    onCapture?(data)
  }

  private func log(_ event: String) {
    Self.log.notice("\(event, privacy: .public)")
  }

  enum Failure: Error { case refused, noMicrophone }
}

/// Runs on the audio thread, so it stays off the main actor.
private final class MicrophoneTap: @unchecked Sendable {
  private let input: AVAudioFormat
  private let converter: AVAudioConverter
  private let deliver: @Sendable (Data) -> Void

  init?(from input: AVAudioFormat, rate: Double, deliver: @escaping @Sendable (Data) -> Void) {
    guard
      let output = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true),
      let converter = AVAudioConverter(from: input, to: output)
    else { return nil }
    converter.downmix = true
    self.input = input
    self.converter = converter
    self.deliver = deliver
  }

  func install(on node: AVAudioInputNode) {
    node.installTap(onBus: 0, bufferSize: 2_048, format: input) { [self] buffer, _ in
      if let data = convert(buffer) { deliver(data) }
    }
  }

  private func convert(_ buffer: AVAudioPCMBuffer) -> Data? {
    let ratio = converter.outputFormat.sampleRate / input.sampleRate
    let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio) + 16)
    guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity)
    else { return nil }
    var supplied = false
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, status in
      if supplied {
        status.pointee = .noDataNow
        return nil
      }
      supplied = true
      status.pointee = .haveData
      return buffer
    }
    guard status != .error, error == nil, output.frameLength > 0,
      let samples = output.int16ChannelData?[0]
    else { return nil }
    return Data(bytes: samples, count: Int(output.frameLength) * MemoryLayout<Int16>.size)
  }
}
