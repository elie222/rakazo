import AVFoundation

/// Plays speech that arrives in real time. It holds back a short lead, so a chunk that comes late
/// leaves no gap, and keeps what was not heard yet, so speech survives a restart of the engine.
/// Every call and callback is on `queue`.
final class LiveSpeechPlayer {
  /// Bounds of the lead. Providers send up to 100 ms at a time, so even the shortest lead waits for
  /// a second chunk; more than that would hold back every reply on a good network.
  private static let leadRange: ClosedRange<TimeInterval> = 0.15...0.45
  private static let leadStep: TimeInterval = 0.1
  /// Given back after each reply without a gap, so one bad moment does not slow the rest of a call.
  private static let leadRecovery: TimeInterval = 0.02
  /// Speech that resumes this soon after running dry was one sentence with a hole in it.
  private static let gapLimit: TimeInterval = 0.35

  let node = AVAudioPlayerNode()
  let format: AVAudioFormat
  var onDrained: (() -> Void)?

  private let queue: DispatchQueue
  private var unheard: [AVAudioPCMBuffer] = []
  private var lead = leadRange.lowerBound
  private var ranDryAt: TimeInterval?
  private var hadGap = false
  /// When the speech handed to the node ends. `heard` comes about 90 ms later, too late to notice
  /// the short gaps that follow one another once the lead is used up.
  private var playsUntil: TimeInterval = 0
  private var engineRunning = false
  private var playing = false
  /// Bumped when scheduled buffers are dropped, so their late callbacks are ignored.
  private var generation = 0

  init(format: AVAudioFormat, queue: DispatchQueue) {
    self.format = format
    self.queue = queue
  }

  func enqueue(_ pcm16: Data) {
    guard let buffer = decode(pcm16) else { return }
    let now = ProcessInfo.processInfo.systemUptime
    if let dry = ranDryAt {
      ranDryAt = nil
      if now - dry < Self.gapLimit { widenLead() }
    }
    if playing, now > playsUntil {
      // One pause wins the lead back; without it every later chunk would leave a gap of its own.
      widenLead()
      playsUntil = now
      if let pause = silence(lasting: lead - duration(of: buffer)) { append(pause) }
    }
    let first = unheard.isEmpty
    append(buffer)
    if engineRunning, !playing { startOnceBuffered(first: first) }
  }

  /// Drops speech the caller talked over.
  func flush() {
    reset()
    unheard = []
    ranDryAt = nil
  }

  /// The engine stopped: what was not heard waits for `engineStarted`.
  func engineStopped() {
    engineRunning = false
    reset()
  }

  func engineStarted() {
    engineRunning = true
    reset()
    unheard.forEach(schedule)
    if !unheard.isEmpty { startOnceBuffered(first: true) }
  }

  private func reset() {
    generation &+= 1
    playing = false
    node.stop()
  }

  private func append(_ buffer: AVAudioPCMBuffer) {
    unheard.append(buffer)
    playsUntil += duration(of: buffer)
    if engineRunning { schedule(buffer) }
  }

  private func widenLead() {
    lead = min(lead + Self.leadStep, Self.leadRange.upperBound)
    hadGap = true
  }

  private func play() {
    playing = true
    playsUntil = ProcessInfo.processInfo.systemUptime + unheard.reduce(0) { $0 + duration(of: $1) }
    node.play()
  }

  private func duration(of buffer: AVAudioPCMBuffer) -> TimeInterval {
    Double(buffer.frameLength) / format.sampleRate
  }

  private func schedule(_ buffer: AVAudioPCMBuffer) {
    let scheduled = generation
    node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      self?.queue.async { self?.heard(scheduled) }
    }
  }

  private func startOnceBuffered(first: Bool) {
    let waiting = unheard.reduce(0) { $0 + duration(of: $1) }
    if waiting >= lead {
      play()
    } else if first {
      // A reply shorter than the lead still plays.
      let current = generation
      queue.asyncAfter(deadline: .now() + lead) { [weak self] in
        guard let self, self.generation == current, self.engineRunning, !self.playing else { return }
        self.play()
      }
    }
  }

  private func heard(_ scheduled: Int) {
    guard scheduled == generation, !unheard.isEmpty else { return }
    unheard.removeFirst()
    guard unheard.isEmpty else { return }
    reset()
    // Restarting the engine does not end this gap. Only new speech or a flush cancels it.
    let dryAt = ProcessInfo.processInfo.systemUptime
    ranDryAt = dryAt
    queue.asyncAfter(deadline: .now() + Self.gapLimit) { [weak self] in
      guard let self, self.ranDryAt == dryAt else { return }
      self.ranDryAt = nil
      if !self.hadGap {
        self.lead = max(self.lead - Self.leadRecovery, Self.leadRange.lowerBound)
      }
      self.hadGap = false
      self.onDrained?()
    }
  }

  private func silence(lasting seconds: TimeInterval) -> AVAudioPCMBuffer? {
    let count = AVAudioFrameCount(max(0, seconds) * format.sampleRate)
    guard count > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count),
      let samples = buffer.floatChannelData?[0]
    else { return nil }
    buffer.frameLength = count
    samples.update(repeating: 0, count: Int(count))
    return buffer
  }

  private func decode(_ pcm16: Data) -> AVAudioPCMBuffer? {
    let count = pcm16.count / 2
    guard count > 0,
      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
      let samples = buffer.floatChannelData?[0]
    else { return nil }
    buffer.frameLength = AVAudioFrameCount(count)
    pcm16.withUnsafeBytes { raw in
      for index in 0..<count {
        let sample = raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self)
        samples[index] = Float(Int16(littleEndian: sample)) / 32768
      }
    }
    return buffer
  }
}
