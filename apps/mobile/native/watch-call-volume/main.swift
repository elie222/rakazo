import AVFoundation

// Renders the bot's voice offline at each level, wired as in WatchCallAudio.
let engine = AVAudioEngine()
let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
let player = LiveSpeechPlayer(format: format, queue: .main)
engine.attach(player.node)
engine.connect(player.node, to: engine.mainMixerNode, format: format)
try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 1200)
try engine.start()
player.engineStarted()
player.enqueue(Data(repeating: 64, count: 240_000))
let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1200)!

func loudness(at level: Double) throws -> Float {
  engine.mainMixerNode.outputVolume = WatchCallVolume(level: level).gain
  // The mixer glides to a new volume.
  for _ in 0..<4 {
    let status = try engine.renderOffline(1200, to: buffer)
    precondition(status == .success)
  }
  return abs(buffer.floatChannelData![0][1199])
}

let full = try loudness(at: 1)
precondition(full > 0.1)
var last = full
for step in 1...16 {
  let quieter = try loudness(at: 1 - Double(step) * WatchCallVolume.step)
  precondition(quieter < last * 0.95, "every step of the crown is heard")
  last = quieter
}
precondition(last > 0 && last < full * 0.1)

// Speech the caller talks over is lowered by the player, and neither undoes the other.
player.node.volume = LiveSpeechPlayer.duckedVolume
let ducked = try loudness(at: 0.5)
player.node.volume = 1
let restored = try loudness(at: 0.5)
precondition(abs(ducked / restored - LiveSpeechPlayer.duckedVolume) < 0.01)
precondition(abs(restored / full - 0.25) < 0.01)

let suite = "watch-call-volume-\(UUID().uuidString)"
let defaults = UserDefaults(suiteName: suite)!
defer { defaults.removePersistentDomain(forName: suite) }
precondition(WatchCallVolume(savedIn: defaults).gain == 1, "a first call is as loud as the watch")
var volume = WatchCallVolume(level: 0.6)
volume.save(in: defaults)
precondition(WatchCallVolume(savedIn: defaults) == volume, "the next call keeps the level")
volume.level -= 1
precondition(volume.level == 0.2, "the bot is never silent")
volume.level += 5
precondition(volume.gain == 1)
