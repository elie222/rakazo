import AVFoundation
import ExpoModulesCore

/// Full-duplex 24 kHz mono PCM16 capture and playback with hardware voice processing (AEC/AGC/NS).
public class RakazoLiveAudioModule: Module {
  private let queue = DispatchQueue(label: "com.rakazo.liveaudio")
  private let muteLock = NSLock()
  private var meeting: MeetingWriter?
  private var interruptedMeeting: String?
  private var interruptionObserver: NSObjectProtocol?
  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private var playbackFormat: AVAudioFormat?
  private var captureFormat: AVAudioFormat?
  private var converter: AVAudioConverter?
  private var muted = false
  private var muteGeneration: UInt64 = 0
  private var running = false
  private var scheduledBuffers = 0
  private var generation = 0

  public func definition() -> ModuleDefinition {
    Name("RakazoLiveAudio")
    Events("onAudio", "onPlaybackDrained", "onMeetingBlock", "onMeetingError")

    AsyncFunction("prepareMeetingStorage") {
      try MeetingWriter.prepareStorage()
    }

    AsyncFunction("startMeeting") { (uri: String, sampleRate: Double) in
      let writer = try MeetingWriter(uri: uri, sampleRate: sampleRate)
      try self.startEngine(sampleRate: sampleRate, writer: writer)
    }

    AsyncFunction("stopMeeting") { (uri: String) in
      try self.queue.sync {
        // A call or system interruption may already have finalized the file.
        if self.interruptedMeeting == uri { return }
        guard let writer = self.meeting, writer.uri == uri else {
          throw CocoaError(.fileWriteUnknown)
        }
        self.meeting = nil
        self.stopEngineLocked()
        try writer.finish()
      }
    }

    AsyncFunction("start") { (sampleRate: Double) in
      try self.startEngine(sampleRate: sampleRate)
    }

    Function("play") { (base64: String) in
      self.queue.async {
        self.enqueuePcm16(base64: base64)
      }
    }

    Function("flush") {
      self.queue.async {
        self.flushPlaybackLocked()
      }
    }

    Function("setMuted") { (muted: Bool) in
      self.muteLock.lock()
      self.muted = muted
      self.muteGeneration &+= 1
      self.muteLock.unlock()
    }

    AsyncFunction("stop") {
      self.stopEngine()
    }

    OnDestroy {
      self.stopEngine()
    }
  }

  private func startEngine(sampleRate: Double, writer: MeetingWriter? = nil) throws {
    try queue.sync {
      if writer != nil && running { throw CocoaError(.fileWriteFileExists) }
      stopEngineLocked()
      muteLock.lock()
      muteGeneration &+= 1
      if writer != nil { muted = false }
      muteLock.unlock()

      var sessionActivated = false
      do {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
          .playAndRecord,
          mode: writer == nil ? .voiceChat : .default,
          options: [.defaultToSpeaker, .allowBluetooth, .allowBluetoothA2DP]
        )
        try session.setPreferredSampleRate(sampleRate)
        try session.setPreferredIOBufferDuration(0.02)
        try session.setActive(true)
        sessionActivated = true

        guard
          let playFmt = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sampleRate,
            channels: 1,
            interleaved: false
          ),
          let capFmt = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: sampleRate,
            channels: 1,
            interleaved: true
          )
        else {
          throw NSError(
            domain: "RakazoLiveAudio",
            code: 1,
            userInfo: [NSLocalizedDescriptionKey: "Could not create PCM audio formats."]
          )
        }

        let audioEngine = AVAudioEngine()
        let player = AVAudioPlayerNode()

        // Enable hardware acoustic echo cancellation and noise suppression on the input node.
        if writer == nil { try? audioEngine.inputNode.setVoiceProcessingEnabled(true) }

        audioEngine.attach(player)
        audioEngine.connect(player, to: audioEngine.mainMixerNode, format: playFmt)

        let inputFormat = audioEngine.inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
          throw NSError(
            domain: "RakazoLiveAudio",
            code: 2,
            userInfo: [NSLocalizedDescriptionKey: "Audio input device is unavailable."]
          )
        }
        guard let audioConverter = AVAudioConverter(from: inputFormat, to: capFmt) else {
          throw NSError(
            domain: "RakazoLiveAudio",
            code: 3,
            userInfo: [NSLocalizedDescriptionKey: "Could not create audio resampler."]
          )
        }

        self.engine = audioEngine
        self.playerNode = player
        self.playbackFormat = playFmt
        self.captureFormat = capFmt
        self.converter = audioConverter
        self.scheduledBuffers = 0
        self.generation &+= 1
        self.running = true

        let backlog = writer.map { _ in MeetingBacklog() }
        audioEngine.inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) {
          [weak self] buffer, _ in
          guard let self = self else { return }
          self.muteLock.lock()
          let isMutedNow = self.muted
          let capturedMuteGen = self.muteGeneration
          self.muteLock.unlock()
          if isMutedNow { return }
          if let backlog, let writer {
            switch backlog.admit() {
            case .accepted: break
            case .stopped: return
            case .overflow:
              self.queue.async { [weak self] in
                guard let self, self.meeting === writer else { return }
                self.stopEngineLocked()
              }
              return
            }
          }
          self.handleCapturedBuffer(
            buffer,
            inputRate: inputFormat.sampleRate,
            targetRate: sampleRate,
            backlog: backlog,
            capturedMuteGen: capturedMuteGen
          )
        }

        audioEngine.prepare()
        if let writer {
          interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification, object: session, queue: nil
          ) { [weak self] note in
            guard let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              type == AVAudioSession.InterruptionType.began.rawValue
            else { return }
            self?.queue.async { [weak self] in
              guard let self, self.meeting === writer else { return }
              self.stopEngineLocked()
            }
          }
        }
        try audioEngine.start()
        meeting = writer
        if writer == nil { player.play() }
      } catch {
        stopEngineLocked(deactivateSession: sessionActivated)
        throw error
      }
    }
  }

  private func handleCapturedBuffer(
    _ buffer: AVAudioPCMBuffer,
    inputRate: Double,
    targetRate: Double,
    backlog: MeetingBacklog?,
    capturedMuteGen: UInt64
  ) {
    queue.async { [weak self] in
      defer { backlog?.release() }
      guard let self = self, self.running else { return }
      self.muteLock.lock()
      let stillUnmuted = !self.muted && self.muteGeneration == capturedMuteGen
      self.muteLock.unlock()
      guard
        stillUnmuted,
        let converter = self.converter,
        let targetFormat = self.captureFormat
      else { return }

      let ratio = targetRate / inputRate
      let capacity = AVAudioFrameCount(max(1, Int(ceil(Double(buffer.frameLength) * ratio)) + 16))
      guard let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else {
        return
      }

      var consumed = false
      var convertError: NSError?
      let status = converter.convert(to: outBuffer, error: &convertError) { _, outStatus in
        if consumed {
          outStatus.pointee = .noDataNow
          return nil
        }
        consumed = true
        outStatus.pointee = .haveData
        return buffer
      }

      guard status != .error, convertError == nil, outBuffer.frameLength > 0,
        let channelData = outBuffer.int16ChannelData
      else { return }

      let byteCount = Int(outBuffer.frameLength) * MemoryLayout<Int16>.size
      let data = Data(bytes: channelData[0], count: byteCount)
      if let writer = self.meeting {
        do {
          try writer.append(data) { index in
            self.sendEvent("onMeetingBlock", ["uri": writer.uri, "index": index])
          }
        } catch {
          self.meeting = nil
          self.stopEngineLocked()
          self.sendEvent("onMeetingError", ["uri": writer.uri])
        }
      } else {
        self.sendEvent("onAudio", ["base64": data.base64EncodedString()])
      }
    }
  }

  private func enqueuePcm16(base64: String) {
    guard running, let player = playerNode, let format = playbackFormat else { return }
    guard let data = Data(base64Encoded: base64), data.count >= 2 else { return }

    let sampleCount = data.count / 2
    guard let buffer = AVAudioPCMBuffer(
      pcmFormat: format,
      frameCapacity: AVAudioFrameCount(sampleCount)
    ) else { return }
    buffer.frameLength = AVAudioFrameCount(sampleCount)

    guard let floatData = buffer.floatChannelData?[0] else { return }
    data.withUnsafeBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for i in 0..<sampleCount {
        floatData[i] = Float(Int16(littleEndian: samples[i])) / 32768.0
      }
    }

    let currentGen = generation
    scheduledBuffers += 1
    if !player.isPlaying {
      player.play()
    }
    player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      self?.queue.async {
        guard let self = self, self.running, self.generation == currentGen else { return }
        self.scheduledBuffers = max(0, self.scheduledBuffers - 1)
        if self.scheduledBuffers == 0 {
          self.sendEvent("onPlaybackDrained", [:])
        }
      }
    }
  }

  private func flushPlaybackLocked() {
    generation &+= 1
    scheduledBuffers = 0
    guard running, let player = playerNode else { return }
    player.stop()
    player.reset()
    player.play()
  }

  private func stopEngine() {
    queue.sync {
      stopEngineLocked()
    }
  }

  private func stopEngineLocked(deactivateSession: Bool = false) {
    if let interruptionObserver {
      NotificationCenter.default.removeObserver(interruptionObserver)
      self.interruptionObserver = nil
    }
    if let writer = meeting {
      meeting = nil
      do {
        try writer.finish()
        interruptedMeeting = writer.uri
      } catch {
        // stopMeeting must reject an uncommitted tail, even after an interruption.
        interruptedMeeting = nil
      }
      sendEvent("onMeetingError", ["uri": writer.uri])
    }
    let wasRunning = running
    running = false
    generation &+= 1
    scheduledBuffers = 0

    if let engine = engine {
      engine.inputNode.removeTap(onBus: 0)
      playerNode?.stop()
      engine.stop()
    }
    engine = nil
    playerNode = nil
    playbackFormat = nil
    captureFormat = nil
    converter = nil

    if wasRunning || deactivateSession {
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }
}
