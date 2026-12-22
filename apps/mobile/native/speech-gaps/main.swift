import AVFoundation

// Run by plugins/watch-call-link.test.js. Plays chunks that arrive at given times, on a clock and
// a speaker of its own: nothing here waits, and the same arrivals always sound the same.

let chunk = 100
let step = 10

struct Arrival {
  let at: Int
  var loud = true
}

/// What the caller hears, as stretches of speech ("S"), quiet from the model ("q") and nothing ("-").
func heard(_ arrivals: [Arrival]) -> String {
  let format = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1)!
  let engine = AVAudioEngine()
  var now = 0
  var timers: [(at: Int, run: () -> Void)] = []
  var queued: [(kind: Character, left: Int, heard: () -> Void)] = []
  let after = { (delay: TimeInterval, run: @escaping () -> Void) in
    timers.append((now + Int((delay * 1000).rounded()), run))
  }
  let player = LiveSpeechPlayer(
    format: format, queue: .main,
    device: .init(
      now: { TimeInterval(now) / 1000 }, after: after,
      schedule: { buffer, heard in
        let level = buffer.floatChannelData![0][0]
        queued.append((level > 0.1 ? "S" : level > 0 ? "q" : "-", Int(buffer.frameLength) / 24, heard))
      }))
  engine.attach(player.node)
  engine.connect(player.node, to: engine.mainMixerNode, format: format)
  try! engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 240)
  try! engine.start()
  player.engineStarted()

  var arriving = arrivals[...]
  var stretches: [(kind: Character, ms: Int)] = []
  while now < arrivals.last!.at + 2_000 {
    while let next = arriving.first, next.at <= now {
      arriving.removeFirst()
      let samples = [Int16](repeating: next.loud ? 8_000 : 100, count: chunk * 24)
      player.enqueue(samples.withUnsafeBufferPointer { Data(buffer: $0) })
    }
    let due = timers.filter { $0.at <= now }
    timers.removeAll { $0.at <= now }
    due.forEach { $0.run() }
    var kind: Character = "-"
    if player.node.isPlaying, !queued.isEmpty {
      kind = queued[0].kind
      queued[0].left -= step
      // The speaker reports a buffer about this long after it was handed over.
      if queued[0].left <= 0 { after(0.09, queued.removeFirst().heard) }
    }
    if stretches.last?.kind == kind {
      stretches[stretches.count - 1].ms += step
    } else {
      stretches.append((kind, step))
    }
    now += step
  }
  return stretches.dropFirst().dropLast().map { "\($0.kind)\($0.ms)" }.joined(separator: " ")
}

func expect(_ actual: String, _ expected: String, line: Int = #line) {
  guard actual != expected else { return }
  FileHandle.standardError.write(Data("main.swift:\(line): expected \(expected), got \(actual)\n".utf8))
  exit(1)
}

// Smooth replies never use up the head start: a chunk a little late still leaves no gap.
do {
  let replies = (0..<8).flatMap { reply in (0..<6).map { Arrival(at: reply * 2_000 + $0 * chunk) } }
  let last = (0..<10).map { Arrival(at: 16_000 + $0 * chunk + ($0 == 5 ? 60 : 0)) }
  let stretches = heard(replies + last).split(separator: " ")
  expect(
    stretches.filter { $0.first == "S" }.joined(separator: " "),
    [String](repeating: "S600", count: 8).joined(separator: " ") + " S1000")
}
