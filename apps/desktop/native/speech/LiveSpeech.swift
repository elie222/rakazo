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
  let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [])
  let analyzer = SpeechAnalyzer(modules: [transcriber])
  let data = FileHandle.standardInput.readDataToEndOfFile()
  guard data.count > 0, data.count <= 960000, data.count.isMultiple(of: 2),
    let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: false),
    let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(data.count / 2)),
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
#endif
