import AVFoundation

/// The samples of a captured buffer in the converter's format.
func pcm16(from buffer: AVAudioPCMBuffer, with converter: AVAudioConverter) -> Data? {
  let ratio = converter.outputFormat.sampleRate / converter.inputFormat.sampleRate
  let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio) + 16)
  guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity)
  else { return nil }
  var consumed = false
  var error: NSError?
  let status = converter.convert(to: output, error: &error) { _, inputStatus in
    if consumed {
      inputStatus.pointee = .noDataNow
      return nil
    }
    consumed = true
    inputStatus.pointee = .haveData
    return buffer
  }
  guard status != .error, error == nil, output.frameLength > 0,
    let samples = output.int16ChannelData?[0]
  else { return nil }
  return Data(bytes: samples, count: Int(output.frameLength) * MemoryLayout<Int16>.size)
}
