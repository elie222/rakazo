import AVFoundation

// Render the actual queued player offline. No microphone, speaker, network or wall-clock sleeps.
let engine = AVAudioEngine()
let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
var timers: [(at: TimeInterval, run: () -> Void)] = []
var clock: TimeInterval = 0
var scheduled: [AVAudioPCMBuffer] = []
let player = LiveSpeechPlayer(
  format: format, queue: .main,
  device: .init(
    now: { clock }, after: { delay, run in timers.append((clock + delay, run)) },
    schedule: { buffer, _ in scheduled.append(buffer) }))
engine.attach(player.node)
engine.connect(player.node, to: engine.mainMixerNode, format: format)
try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1200)
try engine.start()
player.engineStarted()
let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1200)!
func render() throws -> Float {
  let status = try engine.renderOffline(1200, to: buffer)
  precondition(status == .success)
  return abs(buffer.floatChannelData![0][1199])
}
/// The volume after each 10 ms from now on.
func volumes(forMs ms: Int) -> [Float] {
  (0..<ms / 10).map { _ in
    clock += 0.01
    let due = timers.filter { $0.at <= clock + 0.001 }
    timers.removeAll { $0.at <= clock + 0.001 }
    due.forEach { $0.run() }
    return player.node.volume
  }
}
/// The largest change between neighbours, starting from `first`.
func largestStep(from first: Float, _ levels: [Float]) -> Float {
  zip([first] + levels, levels).map { abs($0 - $1) }.max()!
}

player.enqueue(Data(repeating: 64, count: 96000))
scheduled.forEach { player.node.scheduleBuffer($0, completionHandler: nil) }
let speech = Data(repeating: 12, count: 2400)
let softer = Data(repeating: 4, count: 2400)
let quietRoom = Data(repeating: 2, count: 2400)
let normal = try render()
precondition(normal > 0.1)
_ = player.microphone(speech, at: 0)
_ = player.microphone(quietRoom, at: 0.25)
let afterNoise = try render()
precondition(afterNoise == normal)
for i in 0...12 {
  precondition(player.microphone(softer, at: 0.3 + Double(i) * 0.05).duckedMs == nil)
}
player.restoreVolume()
var events = [Int]()
for i in 0...6 {
  if let ms = player.microphone(i.isMultiple(of: 2) ? speech : softer, at: 1 + Double(i) * 0.05).duckedMs {
    events.append(ms)
  }
}
precondition(events == [300])
let down = volumes(forMs: 40)
precondition(down.last == LiveSpeechPlayer.duckedVolume && largestStep(from: 1, down) < 0.2)
_ = try render()
let quiet = try render()
precondition(abs(quiet / normal - LiveSpeechPlayer.duckedVolume) < 0.01)
_ = player.microphone(quietRoom, at: 1.6)
let up = volumes(forMs: 80)
precondition(up.last == 1 && largestStep(from: LiveSpeechPlayer.duckedVolume, up) < 0.1)
_ = try render()
let restored = try render()
precondition(restored == normal)

// A knock or a footstep is too short to lower the reply.
_ = player.microphone(speech, at: 2)
_ = player.microphone(softer, at: 2.1)
precondition(player.microphone(speech, at: 2.2).duckedMs == nil)
_ = player.microphone(softer, at: 2.3)
_ = player.microphone(speech, at: 2.4)
// The reply is dropped in the middle of the fade, whose late steps must not lower the next one.
precondition(volumes(forMs: 20).last! < 1)
player.flush()
precondition(volumes(forMs: 40).allSatisfy { $0 == 1 })
engine.stop()
