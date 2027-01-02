import AVFoundation

/// Plays speech that arrives in real time. It holds back a short lead, so a chunk that comes late
/// leaves no gap, and keeps what was not heard yet, so speech survives a restart of the engine.
/// Every call and callback is on `queue`.
final class LiveSpeechPlayer {
  /// The clock and the speaker, which a test replaces to run without waiting.
  struct Device {
    let now: () -> TimeInterval
    let after: (_ delay: TimeInterval, _ run: @escaping () -> Void) -> Void
    /// Calls `heard` once the buffer was played.
    let schedule: (_ buffer: AVAudioPCMBuffer, _ heard: @escaping () -> Void) -> Void
  }

  /// Providers send up to 100 ms at a time, so even the shortest lead waits for a second chunk:
  /// a reply that starts with one runs dry whenever the next is a moment late.
  private static let leadRange: ClosedRange<TimeInterval> = 0.15...0.45
  private static let leadStep: TimeInterval = 0.1
  /// Given back after each reply without a gap, so one bad moment does not slow the rest of a call.
  private static let leadRecovery: TimeInterval = 0.02
  /// Speech that resumes this soon after running dry was one sentence with a hole in it.
  private static let gapLimit: TimeInterval = 0.35

  /// The server gives a longer pause as this long, so it does not tell when the speech was due.
  private static let longestPause: TimeInterval = 1
  /// About one chunk: speech this little behind its pause is not late.
  private static let pauseSlack: TimeInterval = 0.1

  /// Quieter under the caller, but still understood: what lowers the reply is often only noise.
  static let duckedVolume: Float = 0.4
  /// Longer than a footstep or a knock. The server stops the reply for a real interruption.
  private static let duckAfter: TimeInterval = 0.3
  private static let fadeStep: TimeInterval = 0.01

  let node: AVAudioPlayerNode
  let format: AVAudioFormat
  var onStarted: (() -> Void)?
  var onDrained: (() -> Void)?
  /// Nothing was heard for this long in the middle of speech; called when the speech goes on.
  /// `late` is how long the speech was missing; the player waits for the rest to win its lead back.
  var onGap: ((_ length: TimeInterval, _ late: TimeInterval) -> Void)?

  private let device: Device
  private var unheard: [AVAudioPCMBuffer] = []
  /// Includes the lead still waiting to play, so a pipe reader can bound both memory and delay.
  var queuedAudio: (buffers: Int, frames: Int) {
    (unheard.count, unheard.reduce(0) { $0 + Int($1.frameLength) })
  }

  private var lead: TimeInterval = 0.15
  private var ranDryAt: TimeInterval?
  /// When the last speech ended, until it is clear whether what follows left a gap.
  private var silentSince: TimeInterval?
  private var inGap = false
  /// When there was speech to play again.
  private var speechBackAt: TimeInterval = 0
  /// The server marks pauses, so any other wait is a gap however long it is.
  private var pausesMarked = false
  private var hadGap = false
  /// When the speech handed to the node ends. `heard` comes about 90 ms later, too late to notice
  /// the short gaps that follow one another once the lead is used up.
  private var playsUntil: TimeInterval = 0
  private var engineRunning = false
  private var playing = false
  /// Bumped when scheduled buffers are dropped, so their late callbacks are ignored.
  private var generation = 0
  private var overlapStart: TimeInterval?
  private var lastSpeech: TimeInterval?
  private var ducked = false
  /// Bumped when the volume gets a new target, so the steps of an older fade are ignored.
  private var fade = 0
  private var lowPower = Double.infinity
  private var highPower = 0.0

  init(format: AVAudioFormat, queue: DispatchQueue, device: Device? = nil) {
    let node = AVAudioPlayerNode()
    self.node = node
    self.format = format
    self.device = device ?? Device(
      now: { ProcessInfo.processInfo.systemUptime },
      after: { delay, run in queue.asyncAfter(deadline: .now() + delay, execute: run) },
      schedule: { buffer, heard in
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { _ in
          queue.async(execute: heard)
        }
      })
  }

  /// `pause` is the silence the server left out before this chunk, when it says so. Waiting for
  /// the chunk was then no gap: the speaker paused, and the pause is played as long as it was,
  /// except by speech that is behind, which catches up in it.
  func enqueue(_ pcm16: Data, afterPause pause: TimeInterval? = nil) {
    guard let buffer = decode(pcm16) else { return }
    let now = device.now()
    let first = unheard.isEmpty
    if pause != nil { pausesMarked = true }
    // The first chunk after the silence tells; the ones that fill up the lead behind it do not.
    if let silent = silentSince, !inGap {
      let due = silent + (pause ?? 0)
      if let pause {
        inGap = pause < Self.longestPause && now - due > Self.pauseSlack
      } else {
        inGap = ranDryAt != nil || pausesMarked
      }
      silentSince = inGap ? due : nil
    }
    if inGap, first { speechBackAt = now }
    if let pause, playing || ranDryAt != nil {
      ranDryAt = nil
      let resumesAt = min(playsUntil + pause, now + lead)
      playsUntil = max(playsUntil, now)
      if let silence = silence(lasting: resumesAt - playsUntil) { append(silence) }
    }
    if let dry = ranDryAt {
      ranDryAt = nil
      if now - dry < Self.gapLimit { widenLead() }
    }
    if playing, now > playsUntil {
      // One pause wins the lead back; without it every later chunk would leave a gap of its own.
      widenLead()
      let ended = playsUntil
      playsUntil = now
      if let pause = silence(lasting: lead - duration(of: buffer)) { append(pause) }
      onGap?(playsUntil - ended, now - ended)
    }
    append(buffer)
    if engineRunning, !playing { startOnceBuffered(first: first) }
  }

  /// A stronger signal is needed for local attenuation than for estimating turn timings.
  /// This runs after echo cancellation. It never gates the audio sent to the provider.
  func microphone(_ pcm: Data, at now: TimeInterval) -> (voiced: Bool, duckedMs: Int?) {
    let power = pcm.withUnsafeBytes { raw -> Double in
      let samples = raw.bindMemory(to: Int16.self)
      let energy = samples.reduce(0.0) { $0 + Double($1) * Double($1) }
      return energy / Double(max(1, samples.count))
    }
    return (power > 328 * 328, callerAudio(power: power, at: now))
  }

  /// Lower the already queued reply locally while the caller talks. Never discard it on
  /// microphone energy alone. The provider still decides whether the turn was interrupted.
  private func callerAudio(power: Double, at now: TimeInterval) -> Int? {
    guard playing else { return nil }
    if let lastSpeech, now - lastSpeech > (ducked ? 0.18 : 0.13) { restoreVolume() }
    guard power > 520 * 520 else { return nil }
    // Require modulation as well as energy. A steady fan should leave the reply alone.
    lowPower = min(lowPower, power)
    highPower = max(highPower, power)
    lastSpeech = now
    guard let start = overlapStart else {
      overlapStart = now
      return nil
    }
    guard now - start >= (ducked ? 0.5 : Self.duckAfter) else { return nil }
    if highPower < 1.5 * lowPower {
      restoreVolume()
      return nil
    }
    overlapStart = now
    lowPower = power
    highPower = power
    guard !ducked else { return nil }
    ducked = true
    fadeVolume(to: Self.duckedVolume, steps: 4)
    return Int(((now - start) * 1000).rounded())
  }

  func restoreVolume() {
    lastSpeech = nil
    lowPower = .infinity
    highPower = 0
    overlapStart = nil
    if ducked { fadeVolume(to: 1, steps: 8) }
    ducked = false
  }

  /// The node has no volume ramp of its own, and a jump in the middle of a word clicks.
  private func fadeVolume(to target: Float, steps: Int) {
    fade &+= 1
    let current = fade
    let start = node.volume
    for step in 1...steps {
      device.after(Double(step) * Self.fadeStep) { [weak self] in
        guard let self, self.fade == current else { return }
        self.node.volume = target + (start - target) * Float(steps - step) / Float(steps)
      }
    }
  }

  /// Drops speech the caller talked over.
  func flush() {
    reset()
    unheard = []
    ranDryAt = nil
    silentSince = nil
    inGap = false
  }

  /// The engine stopped: what was not heard waits for `engineStarted`.
  func engineStopped() {
    if playing {
      silentSince = device.now()
      inGap = true
    }
    engineRunning = false
    reset()
  }

  func engineStarted() {
    engineRunning = true
    if !unheard.isEmpty { speechBackAt = device.now() }
    reset()
    unheard.forEach(schedule)
    if !unheard.isEmpty { startOnceBuffered(first: true) }
  }

  private func reset() {
    generation &+= 1
    playing = false
    node.stop()
    restoreVolume()
    // Nothing plays now, so the next reply starts at full volume instead of fading in.
    fade &+= 1
    node.volume = 1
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
    if inGap, let silentSince { onGap?(device.now() - silentSince, speechBackAt - silentSince) }
    silentSince = nil
    inGap = false
    playsUntil = device.now() + unheard.reduce(0) { $0 + duration(of: $1) }
    node.play()
    onStarted?()
  }

  private func duration(of buffer: AVAudioPCMBuffer) -> TimeInterval {
    Double(buffer.frameLength) / format.sampleRate
  }

  private func schedule(_ buffer: AVAudioPCMBuffer) {
    let scheduled = generation
    device.schedule(buffer) { [weak self] in self?.heard(scheduled) }
  }

  private func startOnceBuffered(first: Bool) {
    let waiting = unheard.reduce(0) { $0 + duration(of: $1) }
    if waiting >= lead {
      play()
    } else if first {
      // A reply shorter than the lead still plays.
      let current = generation
      device.after(lead) { [weak self] in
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
    let dryAt = device.now()
    ranDryAt = dryAt
    silentSince = playsUntil
    device.after(Self.gapLimit) { [weak self] in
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
