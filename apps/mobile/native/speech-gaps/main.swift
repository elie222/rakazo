import AVFoundation

// Run by plugins/watch-call-link.test.js. Plays chunks that arrive at given times, on a clock and
// a speaker of its own: nothing here waits, and the same arrivals always sound the same.

let chunk = 100
let step = 10

struct Arrival {
  let at: Int
  var loud = true
  var pauseMs: Int?
}

/// The gaps the player reported while the last arrivals played, in milliseconds.
var reported: [Int] = []
/// How long the speech was missing in each, in milliseconds.
var reportedLate: [Int] = []

/// What the caller hears, as stretches of speech ("S"), quiet from the model ("q") and nothing ("-").
/// The system can stop the engine for a while, as when headphones connect.
func heard(_ arrivals: [Arrival], engineStops: Range<Int>? = nil) -> String {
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
  reported = []
  reportedLate = []
  player.onGap = {
    reported.append(Int(($0 * 1000).rounded()))
    reportedLate.append(Int(($1 * 1000).rounded()))
  }
  engine.attach(player.node)
  engine.connect(player.node, to: engine.mainMixerNode, format: format)
  try! engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 240)
  try! engine.start()
  player.engineStarted()

  var arriving = arrivals[...]
  var stretches: [(kind: Character, ms: Int)] = []
  while now < arrivals.last!.at + 2_000 {
    if now == engineStops?.lowerBound {
      player.engineStopped()
      queued = []
    }
    if now == engineStops?.upperBound { player.engineStarted() }
    while let next = arriving.first, next.at <= now {
      arriving.removeFirst()
      let samples = [Int16](repeating: next.loud ? 8_000 : 100, count: chunk * 24)
      player.enqueue(
        samples.withUnsafeBufferPointer { Data(buffer: $0) },
        afterPause: next.pauseMs.map { TimeInterval($0) / 1000 })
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

/// A model that speaks for a second and pauses, over and over, and what the server passes on of it:
/// 400 ms of each pause, then nothing, then the last quiet chunk together with the next word.
func sentences(pause: Int) -> [Arrival] {
  (0..<5).flatMap { sentence -> [Arrival] in
    let start = sentence * (1_000 + pause)
    let speech = (0..<10).map { Arrival(at: start + $0 * chunk) }
    let quiet = (10..<14).map { Arrival(at: start + $0 * chunk, loud: false) }
    let held = Arrival(at: start, loud: false, pauseMs: pause - 400 - chunk)
    return (sentence > 0 ? [held] : []) + speech + quiet
  }
}

/// The same with one chunk late, and with it whatever waits behind it on the connection.
func delay(_ arrivals: [Arrival], chunk stuck: Int, by late: Int) -> [Arrival] {
  arrivals.enumerated().map { index, arrival in
    let at = index < stuck ? arrival.at : max(arrival.at, arrivals[stuck].at + late)
    return Arrival(at: at, loud: arrival.loud, pauseMs: arrival.pauseMs)
  }
}

/// How long the caller hears each pause between the sentences.
func pauses(_ arrivals: [Arrival]) -> String {
  let sound = heard(arrivals).split(separator: " ")
  let quiet = sound.split { $0.first == "S" }.map { $0.reduce(0) { $0 + Int($1.dropFirst())! } }
  return quiet.prefix(4).map(String.init).joined(separator: " ")
}

// A pause between sentences lasts as long as the speaker made it, however many there are, also
// once a gap has made the player hold back more: the one here is the first stretch without speech.
for pause in stride(from: 500, through: 1_000, by: 100) {
  expect(pauses(sentences(pause: pause)), "\(pause) \(pause) \(pause) \(pause)")
  let afterGap = pauses(delay(sentences(pause: pause), chunk: 5, by: 120))
  expect(afterGap, "170 \(pause) \(pause) \(pause)")
}

// Speech that fell behind catches up in the pauses instead of staying late for the whole call.
do {
  let sound = pauses(delay(sentences(pause: 700), chunk: 5, by: 1_500))
  expect(sound.split(separator: " ").dropFirst().joined(separator: " "), "500 500 500")
}

// The last words play also when they are shorter than the head start and nothing follows them.
do {
  let speech = (0..<3).map { Arrival(at: $0 * chunk) }
  let sound = heard(speech + [Arrival(at: 500, pauseMs: 130)])
  expect(sound, "S300 -280 S100")
}

/// The silences in the middle of speech, in milliseconds.
func gaps(in sound: String) -> [Int] {
  let parts = sound.split(separator: " ")
  return parts.indices.dropFirst().dropLast().compactMap { index in
    let between = parts[index - 1].first == "S" && parts[index + 1].first == "S"
    return parts[index].first == "-" && between ? Int(parts[index].dropFirst()) : nil
  }
}

// Every gap is reported as long as the caller hears it, and no pause or new reply is.
for late in [0, 120, 180, 260, 600, 1_500] {
  let gap = gaps(in: heard(delay(sentences(pause: 700), chunk: 32, by: late)))
  expect("\(reported)", "\(gap)")
  expect("\(gap.count)", late > 0 ? "1" : "0")
}
// A pause that ends late is a gap for as long as it is late, unless it is one the server cut short,
// which can have been any length.
for late in [0, 300, 600, 1_500] {
  let sound = pauses(delay(sentences(pause: 700), chunk: 14, by: late))
  let excess = Int(sound.split(separator: " ")[0])! - 700
  expect("\(reported)", late > 0 ? "[\(excess)]" : "[]")
  expect("\(excess > 0)", "\(late > 0)")
}
do {
  _ = heard(delay(sentences(pause: 1_500), chunk: 14, by: 2_000))
  expect("\(reported)", "[]")
}
// A first reply starts with one chunk to spare, so the speech is missing for as long as a chunk is
// late beyond that, however long the player then waits to win its lead back.
for beyond in [10, 60, 100, 200] {
  let speech = (0..<10).map { Arrival(at: $0 * chunk) }
  let gap = gaps(in: heard(delay(speech, chunk: 5, by: chunk + beyond)))
  expect("\(reported)", "\(gap)")
  expect("\(reportedLate)", "[\(beyond)]")
}
// So it is when the speech goes on at its own pace, and the player has to wait for a second chunk.
do {
  let gap = gaps(in: heard((0..<10).map { Arrival(at: $0 * chunk + ($0 < 5 ? 0 : 300)) }))
  expect("\(reported)", "\(gap)")
  expect("\(reportedLate)", "[200]")
  expect("\(gap[0] > 200)", "true")
}
// A provider that marks no pauses: only a short wait is surely a gap.
for late in [260, 320, 400] {
  let speech = (0..<10).map { Arrival(at: $0 * chunk) }
  let gap = gaps(in: heard(delay(speech, chunk: 5, by: late)))
  expect("\(reported)", "\(gap)")
  expect("\(gap.count)", "1")
}
do {
  _ = heard((0..<10).map { Arrival(at: $0 * chunk) }, engineStops: 450..<700)
  expect("\(reported)", "[250]")
  expect("\(reportedLate)", "[250]")
}
do {
  _ = heard((0..<3).flatMap { reply in (0..<6).map { Arrival(at: reply * 2_000 + $0 * chunk) } })
  expect("\(reported)", "[]")
}
