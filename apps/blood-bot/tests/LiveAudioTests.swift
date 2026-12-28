import AVFoundation

// Only synthetic PCM and an offline mixer. Never start the microphone or an output device.
@main
enum LiveAudioTests {
  static func main() throws {
    try testConversion()
    testFraming()
    testMute()
    try testInterruption()
  }

  static func testConversion() throws {
    let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
    let converter = AVAudioConverter(from: format, to: LiveAudio.input)!
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4800)!
    buffer.frameLength = 4800
    for channel in 0..<2 {
      buffer.floatChannelData![channel].update(repeating: -0.25, count: 4800)
    }
    let blocks = (0..<20).map { _ in pcm16(from: buffer, with: converter)! }
    // A resampler buffers a variable amount. Two seconds should yield 48,000 mono samples,
    // within one short filter delay, even when individual conversions have different lengths.
    let frames = blocks.reduce(0) { $0 + $1.count / 2 }
    precondition(abs(frames - 48_000) <= 480)
    let converted = blocks.last!
    let sample = converted.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 100, as: Int16.self) }
    precondition(abs(Int(Int16(littleEndian: sample)) + 8192) < 8)
    let chunks = LiveAudio.chunks(converted)
    precondition(chunks.count == 3)
    var decoded = Data()
    for line in chunks {
      precondition(line.hasPrefix("audio ") && line.utf8.count <= 2566)
      decoded.append(Data(base64Encoded: String(line.dropFirst(6)))!)
    }
    precondition(decoded == converted)
  }

  static func testFraming() {
    var framer = AudioFramer()
    var commands: [AudioCommand] = []
    for part in ["sta", "rt\nplay AA", "A= 120\nflush\nmu", "te\nunmute\nstop\n"] {
      precondition(framer.read(Array(part.utf8)[...]) { commands.append($0) })
    }
    precondition(commands == [.start, .play(Data([0, 0]), 120), .flush, .mute(true), .mute(false), .stop])
    for bad in ["play", "play AA==", "play !!!!", "play AAA= -1", "play AAA= 1001", "start extra"] {
      precondition(AudioCommand(bad) == nil)
    }
    precondition(AudioCommand("play " + Data(count: 12_002).base64EncodedString()) == nil)
    precondition(!framer.read(Array(repeating: 88, count: 16_385)[...]) { _ in fatalError() })
  }

  static func testMute() {
    let gate = CaptureGate()
    let pending = (0..<4).map { _ in gate.reserve()! }
    precondition(gate.reserve() == nil)
    gate.mute(true)
    precondition(gate.reserve() == nil)
    gate.mute(false)
    for ticket in pending { precondition(!gate.accept(ticket)) }
    precondition(gate.accept(gate.reserve()!))
  }

  static func testInterruption() throws {
    var events: [String] = []
    let session = LiveAudio(emit: { events.append($0) }, finish: { _ in fatalError() })
    let engine = AVAudioEngine()
    let player = session.player
    let format = LiveAudio.output
    engine.attach(player.node)
    engine.connect(player.node, to: engine.mainMixerNode, format: format)
    try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1200)
    try engine.start()
    defer { engine.stop() }
    player.engineStarted()
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1200)!
    func render() throws -> Float {
      let result = try engine.renderOffline(1200, to: buffer)
      precondition(result == .success)
      return buffer.floatChannelData![0][1199]
    }
    // 0x4000 is half scale in little-endian PCM16.
    let pcm = [Int16](repeating: 0x4000, count: 4800).withUnsafeBytes { Data($0) }
    precondition(session.enqueue(pcm, pause: nil))
    let first = try render()
    precondition(events == ["started"] && abs(first - 0.5) < 0.001)
    session.receive(.flush)
    let silence = try render()
    precondition(silence == 0 && player.queuedAudio.buffers == 0)
    precondition(session.enqueue(pcm, pause: 0))
    let next = try render()
    precondition(events == ["started", "started"] && abs(next - 0.5) < 0.001)
    for _ in 0..<39 { precondition(session.enqueue(pcm, pause: nil)) }
    precondition(!session.enqueue(pcm, pause: nil))
    session.stop()
    precondition(player.queuedAudio.frames == 0 && !player.node.isPlaying)
  }
}
