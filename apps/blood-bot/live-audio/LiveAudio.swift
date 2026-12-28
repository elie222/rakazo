import AVFoundation
import Foundation

enum AudioCommand: Equatable {
  case start, stop, flush, mute(Bool), play(Data, Int?)

  init?(_ line: String) {
    switch line {
    case "start": self = .start
    case "stop": self = .stop
    case "flush": self = .flush
    case "mute": self = .mute(true)
    case "unmute": self = .mute(false)
    default:
      let parts = line.split(separator: " ", omittingEmptySubsequences: false)
      guard (2...3).contains(parts.count), parts[0] == "play",
        let pcm = Data(base64Encoded: String(parts[1])),
        (2...12_000).contains(pcm.count), pcm.count.isMultiple(of: 2)
      else { return nil }
      var pause: Int?
      if parts.count == 3 {
        guard let ms = Int(parts[2]), (0...1000).contains(ms) else { return nil }
        pause = ms
      }
      self = .play(pcm, pause)
    }
  }
}

struct AudioFramer {
  private var pending = Data()

  mutating func read(_ bytes: ArraySlice<UInt8>, handle: (AudioCommand) -> Void) -> Bool {
    for byte in bytes {
      if byte == 10 {
        guard let line = String(data: pending, encoding: .utf8), let command = AudioCommand(line)
        else { return false }
        pending.removeAll(keepingCapacity: true)
        handle(command)
      } else {
        guard pending.count < 16_384 else { return false }
        pending.append(byte)
      }
    }
    return true
  }
}

/// The tap and the main queue can race a mute/unmute pair. Never forward an old buffer
/// and never retain unbounded AVAudioPCMBuffers while the main queue is busy.
final class CaptureGate {
  private let lock = NSLock()
  private var generation: UInt64 = 0
  private var muted = false
  private var pending = 0
  private var lastInput = ProcessInfo.processInfo.systemUptime

  func mute(_ value: Bool) {
    lock.withLock {
      muted = value
      generation &+= 1
    }
  }

  func reserve() -> UInt64? {
    lock.withLock {
      lastInput = ProcessInfo.processInfo.systemUptime
      guard !muted, pending < 4 else { return nil }
      pending += 1
      return generation
    }
  }

  func accept(_ ticket: UInt64) -> Bool {
    lock.withLock {
      pending -= 1
      return !muted && ticket == generation
    }
  }

  var stalled: Bool {
    lock.withLock { ProcessInfo.processInfo.systemUptime - lastInput > 3 }
  }
}

final class LiveAudio {
  static let rate = 24_000.0
  static let output = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1)!
  static let input = AVAudioFormat(
    commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true)!
  let player = LiveSpeechPlayer(format: output, queue: .main)
  private let gate = CaptureGate()
  private var engine: AVAudioEngine?
  private var converter: AVAudioConverter?
  private var watchdog: DispatchSourceTimer?
  private var requested = false
  private let emit: (String) -> Void
  private let finish: (String?) -> Never

  init(emit: @escaping (String) -> Void, finish: @escaping (String?) -> Never) {
    self.emit = emit
    self.finish = finish
    player.onStarted = { emit("started") }
    player.onDrained = { emit("drained") }
  }

  func receive(_ command: AudioCommand) {
    switch command {
    case .stop:
      finish(nil)
    case .start:
      guard !requested else { finish("protocol") }
      requested = true
      AVCaptureDevice.requestAccess(for: .audio) { allowed in
        DispatchQueue.main.async {
          guard allowed else { self.finish("not-allowed") }
          do { try self.start() } catch { self.finish("unavailable") }
        }
      }
    case .mute(let value):
      gate.mute(value)
      converter?.reset()
      player.restoreVolume()
    case .flush:
      player.flush()
    case .play(let pcm, let pause):
      guard engine?.isRunning == true else { finish("not-ready") }
      guard enqueue(pcm, pause: pause) else { finish("overflow") }
    }
  }

  func enqueue(_ pcm: Data, pause: Int?) -> Bool {
    let queued = player.queuedAudio
    guard queued.buffers < 256, queued.frames + pcm.count / 2 <= 24_000 * 8 else { return false }
    player.enqueue(pcm, afterPause: pause.map { Double($0) / 1000 })
    return true
  }

  private func start() throws {
    let engine = AVAudioEngine()
    let input = engine.inputNode
    // The microphone must not echo the bot's own speech back to it.
    try input.setVoiceProcessingEnabled(true)
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0,
      let converter = AVAudioConverter(from: format, to: Self.input)
    else { finish("unavailable") }
    self.engine = engine
    self.converter = converter
    engine.attach(player.node)
    engine.connect(player.node, to: engine.mainMixerNode, format: Self.output)
    input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] buffer, _ in
      guard let self, let ticket = self.gate.reserve() else { return }
      DispatchQueue.main.async {
        guard self.gate.accept(ticket), self.converter === converter else { return }
        guard let data = pcm16(from: buffer, with: converter) else { self.finish("conversion") }
        _ = self.player.microphone(data, at: ProcessInfo.processInfo.systemUptime)
        for line in Self.chunks(data) { self.emit(line) }
      }
    }
    engine.prepare()
    try engine.start()
    player.engineStarted()
    emit("ready")
    let watch = DispatchSource.makeTimerSource(queue: .main)
    watch.schedule(deadline: .now() + 3, repeating: 1)
    watch.setEventHandler { [weak self] in
      guard let self else { return }
      if self.engine?.isRunning != true || self.gate.stalled { self.finish("interrupted") }
    }
    watch.resume()
    watchdog = watch
  }

  static func chunks(_ pcm: Data) -> [String] {
    stride(from: 0, to: pcm.count, by: 1920).map { start in
      let part = pcm[start..<min(start + 1920, pcm.count)]
      return "audio \(part.base64EncodedString())"
    }
  }

  func stop() {
    watchdog?.cancel()
    gate.mute(true)
    converter = nil
    engine?.inputNode.removeTap(onBus: 0)
    player.flush()
    engine?.stop()
    engine = nil
  }
}
