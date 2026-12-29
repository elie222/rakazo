import AVFoundation

// Render the actual queued player offline. No microphone, speaker, network or wall-clock sleeps.
let engine = AVAudioEngine()
let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
let player = LiveSpeechPlayer(format: format, queue: .main)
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

player.enqueue(Data(repeating: 64, count: 96000))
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
for i in 0...8 {
  if let ms = player.microphone(i.isMultiple(of: 2) ? speech : softer, at: 1 + Double(i) * 0.05).duckedMs {
    events.append(ms)
  }
  _ = try render()
}
let quiet = try render()
precondition(events == [200] && quiet < normal * 0.1)
_ = player.microphone(quietRoom, at: 1.6)
_ = try render()
let restored = try render()
precondition(restored == normal)
_ = player.microphone(speech, at: 2)
_ = player.microphone(softer, at: 2.1)
_ = player.microphone(speech, at: 2.2)
precondition(player.node.volume < 0.1)
player.flush()
precondition(player.node.volume == 1)
engine.stop()
