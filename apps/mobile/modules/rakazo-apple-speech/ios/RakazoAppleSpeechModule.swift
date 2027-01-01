import AVFoundation
import ExpoModulesCore
import Foundation
import Speech

/// Streaming speech recognition over Apple's iOS 26+ `SpeechAnalyzer` / `SpeechTranscriber`
/// when the device supports it and the locale's on-device asset is installed.
public class RakazoAppleSpeechModule: Module {
  private var engine: AVAudioEngine?
  private var active = false

  #if compiler(>=6.2)
  private var streamTask: Task<Void, Never>?
  private var stopHandler: (() -> Void)?
  #endif

  public func definition() -> ModuleDefinition {
    Name("RakazoAppleSpeech")
    Events("onResult", "onVolume", "onError", "onEnd")

    AsyncFunction("isLocaleAvailable") { (lang: String) -> Bool in
      #if compiler(>=6.2)
      if #available(iOS 26, *) {
        guard SpeechTranscriber.isAvailable,
          let locale = await SpeechTranscriber.supportedLocale(
            equivalentTo: Locale(identifier: lang))
        else { return false }
        return await SpeechTranscriber.installedLocales.contains(locale)
      }
      #endif
      return false
    }

    AsyncFunction("start") { (lang: String) in
      #if compiler(>=6.2)
      if #available(iOS 26, *) {
        try await self.startAnalyzer(lang: lang)
        return
      }
      #endif
      throw NSError(
        domain: "RakazoAppleSpeech",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "SpeechAnalyzer requires iOS 26 or later."]
      )
    }

    Function("stop") {
      #if compiler(>=6.2)
      self.stopHandler?()
      self.stopHandler = nil
      #endif
    }

    Function("abort") {
      self.abortSession(emitEnd: true)
    }

    OnDestroy {
      self.abortSession(emitEnd: false)
    }
  }

  #if compiler(>=6.2)
  @available(iOS 26, *)
  private func startAnalyzer(lang: String) async throws {
    abortSession(emitEnd: false)
    guard SpeechTranscriber.isAvailable,
      let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: lang)),
      await SpeechTranscriber.installedLocales.contains(locale)
    else {
      throw NSError(
        domain: "RakazoAppleSpeech",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "Apple SpeechAnalyzer locale is not installed."]
      )
    }

    let transcriber = SpeechTranscriber(
      locale: locale,
      transcriptionOptions: [],
      reportingOptions: [.volatileResults],
      attributeOptions: []
    )
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    guard
      let analyzerFormat = await SpeechAnalyzer.bestAvailableAudioFormat(
        compatibleWith: [transcriber])
    else {
      throw NSError(
        domain: "RakazoAppleSpeech",
        code: 3,
        userInfo: [NSLocalizedDescriptionKey: "Unsupported audio format."]
      )
    }

    let audioSession = AVAudioSession.sharedInstance()
    try audioSession.setCategory(
      .playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetooth])
    try audioSession.setActive(true, options: .notifyOthersOnDeactivation)

    let audioEngine = AVAudioEngine()
    let input = audioEngine.inputNode
    let inputFormat = input.outputFormat(forBus: 0)
    guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
      let converter = AVAudioConverter(from: inputFormat, to: analyzerFormat)
    else {
      throw NSError(
        domain: "RakazoAppleSpeech",
        code: 4,
        userInfo: [NSLocalizedDescriptionKey: "Audio capture format unavailable."]
      )
    }

    var inputContinuation: AsyncStream<AnalyzerInput>.Continuation?
    let stream = AsyncStream<AnalyzerInput> { continuation in
      inputContinuation = continuation
    }

    self.engine = audioEngine
    self.active = true

    input.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { [weak self] buffer, _ in
      guard let self, self.active else { return }
      if let channel = buffer.floatChannelData?[0], buffer.frameLength > 0 {
        var sum: Float = 0
        let n = Int(buffer.frameLength)
        for i in 0..<n {
          let s = channel[i]
          sum += s * s
        }
        let level = min(1.0, max(0.0, Double(sqrt(sum / Float(n))) * 8.0))
        self.sendEvent("onVolume", ["level": level])
      }
      let ratio = analyzerFormat.sampleRate / buffer.format.sampleRate
      let frames = AVAudioFrameCount(max(1, Int(ceil(Double(buffer.frameLength) * ratio))))
      guard let out = AVAudioPCMBuffer(pcmFormat: analyzerFormat, frameCapacity: frames) else {
        return
      }
      var consumed = false
      var err: NSError?
      converter.convert(to: out, error: &err) { _, status in
        if consumed {
          status.pointee = .noDataNow
          return nil
        }
        consumed = true
        status.pointee = .haveData
        return buffer
      }
      if err == nil, out.frameLength > 0 {
        inputContinuation?.yield(AnalyzerInput(buffer: out))
      }
    }

    audioEngine.prepare()
    try audioEngine.start()
    try await analyzer.start(inputSequence: stream)

    self.stopHandler = { [weak self] in
      guard let self, self.active else { return }
      self.active = false
      self.stopAudioEngine()
      inputContinuation?.finish()
      Task {
        try? await analyzer.finalizeAndFinishThroughEndOfInput()
      }
    }

    self.streamTask = Task { [weak self] in
      guard let self else { return }
      do {
        var committed = ""
        for try await result in transcriber.results {
          let piece = String(result.text.characters)
          if result.isFinal {
            committed = committed.isEmpty ? piece : "\(committed) \(piece)"
            self.sendEvent("onResult", [
              "text": committed.trimmingCharacters(in: .whitespacesAndNewlines),
              "isFinal": true,
            ])
          } else {
            let whole = committed.isEmpty ? piece : "\(committed) \(piece)"
            self.sendEvent("onResult", [
              "text": whole.trimmingCharacters(in: .whitespacesAndNewlines),
              "isFinal": false,
            ])
          }
        }
      } catch {
        if self.active {
          self.sendEvent("onError", ["error": "network"])
        }
      }
      self.active = false
      self.stopAudioEngine()
      self.sendEvent("onEnd", [:])
    }
  }
  #endif

  private func stopAudioEngine() {
    if let audioEngine = engine {
      audioEngine.inputNode.removeTap(onBus: 0)
      audioEngine.stop()
      engine = nil
    }
  }

  private func abortSession(emitEnd: Bool) {
    let wasActive = active
    active = false
    #if compiler(>=6.2)
    stopHandler = nil
    streamTask?.cancel()
    streamTask = nil
    #endif
    stopAudioEngine()
    if emitEnd && wasActive {
      sendEvent("onEnd", [:])
    }
  }
}
