import AVFoundation
import Foundation
import Speech

#if compiler(>=6.2)
@available(macOS 26, *)
func transcribeLive(_ language: String) async throws -> String? {
  guard SpeechTranscriber.isAvailable,
    let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: language)),
    await SpeechTranscriber.installedLocales.contains(locale)
  else { return nil }
  let transcriber = SpeechTranscriber(
    locale: locale,
    transcriptionOptions: [],
    reportingOptions: [],
    attributeOptions: []
  )
  let analyzer = SpeechAnalyzer(modules: [transcriber])
  let data = FileHandle.standardInput.readDataToEndOfFile()
  guard data.count > 0, data.count <= 960000, data.count.isMultiple(of: 2),
    let format = AVAudioFormat(
      commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false),
    let buffer = AVAudioPCMBuffer(
      pcmFormat: format, frameCapacity: AVAudioFrameCount(data.count / 2)),
    let samples = buffer.int16ChannelData?[0]
  else { return nil }
  buffer.frameLength = buffer.frameCapacity
  data.copyBytes(to: UnsafeMutableRawBufferPointer(start: samples, count: data.count))
  let input = AsyncStream<AnalyzerInput> { stream in
    stream.yield(AnalyzerInput(buffer: buffer))
    stream.finish()
  }
  try await analyzer.start(inputSequence: input)
  async let done: Void = analyzer.finalizeAndFinishThroughEndOfInput()
  var words = ""
  for try await result in transcriber.results where result.isFinal {
    words += String(result.text.characters)
  }
  try await done
  return words.trimmingCharacters(in: .whitespacesAndNewlines)
}

/// Live streaming dictation over Apple's macOS 26 SpeechAnalyzer when the locale's on-device
/// asset is already installed. Emits the same JSON-line protocol as `SFSpeechRecognizer`.
@available(macOS 26, *)
final class StreamingAnalyzerSession {
  private let engine = AVAudioEngine()
  private var continuation: AsyncStream<AnalyzerInput>.Continuation?
  private var analyzer: SpeechAnalyzer?
  private var task: Task<Void, Never>?
  private var stopped = false

  static func installedLocale(for identifier: String) async -> Locale? {
    guard SpeechTranscriber.isAvailable,
      let locale = await SpeechTranscriber.supportedLocale(
        equivalentTo: Locale(identifier: identifier)),
      await SpeechTranscriber.installedLocales.contains(locale)
    else { return nil }
    return locale
  }

  func start(locale: Locale) {
    task = Task { [weak self] in
      guard let self else { return }
      do {
        let transcriber = SpeechTranscriber(
          locale: locale,
          transcriptionOptions: [],
          reportingOptions: [.volatileResults],
          attributeOptions: []
        )
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        self.analyzer = analyzer
        guard
          let analyzerFormat = await SpeechAnalyzer.bestAvailableAudioFormat(
            compatibleWith: [transcriber])
        else {
          end(error: "audio-capture")
        }
        let input = engine.inputNode
        let inputFormat = input.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
          let converter = AVAudioConverter(from: inputFormat, to: analyzerFormat)
        else {
          end(error: "audio-capture")
        }

        let stream = AsyncStream<AnalyzerInput> { continuation in
          self.continuation = continuation
        }
        input.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { [weak self] buffer, _ in
          guard let self, !self.stopped else { return }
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
            self.continuation?.yield(AnalyzerInput(buffer: out))
          }
        }
        engine.prepare()
        try engine.start()
        try await analyzer.start(inputSequence: stream)

        var committed = ""
        for try await result in transcriber.results {
          let piece = String(result.text.characters)
          if result.isFinal {
            committed = committed.isEmpty ? piece : "\(committed) \(piece)"
            emit(["type": "result", "text": committed.trimmingCharacters(in: .whitespacesAndNewlines)])
          } else {
            let whole = committed.isEmpty ? piece : "\(committed) \(piece)"
            emit(["type": "result", "text": whole.trimmingCharacters(in: .whitespacesAndNewlines)])
          }
        }
        end()
      } catch {
        end(error: "network")
      }
    }
  }

  func stop() {
    guard !stopped else { return }
    stopped = true
    engine.stop()
    engine.inputNode.removeTap(onBus: 0)
    continuation?.finish()
    continuation = nil
    Task {
      try? await analyzer?.finalizeAndFinishThroughEndOfInput()
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + finalResultTimeout) { end() }
  }

  func cancel() -> Never {
    stopped = true
    engine.stop()
    engine.inputNode.removeTap(onBus: 0)
    continuation?.finish()
    task?.cancel()
    exit(0)
  }
}
#endif
