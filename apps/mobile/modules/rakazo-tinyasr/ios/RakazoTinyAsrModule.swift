import AVFoundation
import CryptoKit
import ExpoModulesCore
import Foundation
import zlib

#if TINYASR_NATIVE_LINKED
import TinyAsrCore

private func tinyAsrClock() -> Double {
  ProcessInfo.processInfo.systemUptime
}

private func tinyAsrGcdParallelFor(
  _ user: UnsafeMutableRawPointer?,
  _ n: Int,
  _ task: (@convention(c) (UnsafeMutableRawPointer?, Int) -> Void)?,
  _ ctx: UnsafeMutableRawPointer?
) {
  guard let task else { return }
  DispatchQueue.concurrentPerform(iterations: n) { i in
    task(ctx, i)
  }
}

private func performanceCoreCount() -> UInt32 {
  var count: Int32 = 0
  var size = MemoryLayout<Int32>.size
  if sysctlbyname("hw.perflevel0.physicalcpu", &count, &size, nil, 0) == 0, count > 0 {
    return UInt32(count)
  }
  return UInt32(max(1, min(4, ProcessInfo.processInfo.processorCount)))
}
#endif

private enum TinyAsrNativeError: LocalizedError {
  case unavailable
  case modelNotLoaded
  case integrityFailed(String)
  case gzipFailed(String)
  case engineFailed(String)

  var errorDescription: String? {
    switch self {
    case .unavailable:
      return "TinyASR native library is not linked in this build."
    case .modelNotLoaded:
      return "TinyASR model is not loaded."
    case .integrityFailed(let message):
      return message
    case .gzipFailed(let message):
      return message
    case .engineFailed(let message):
      return message
    }
  }
}

/// On-device TinyASR streaming recognizer for iOS using AVAudioEngine (16 kHz mono float)
/// and the Apache-2.0 TinyASR C library.
public class RakazoTinyAsrModule: Module {
  private let queue = DispatchQueue(label: "com.rakazo.tinyasr", qos: .userInitiated)
  private var engine: AVAudioEngine?
  private var converter: AVAudioConverter?
  private var targetFormat: AVAudioFormat?
  private var active = false
  private var loadedModelPath: String?

  #if TINYASR_NATIVE_LINKED
  private var models: OpaquePointer?
  private var session: OpaquePointer?
  #endif

  public func definition() -> ModuleDefinition {
    Name("RakazoTinyAsr")
    Constant("isNativeAvailable") {
      #if TINYASR_NATIVE_LINKED
      return true
      #else
      return false
      #endif
    }
    Events("onEvents", "onVolume", "onError", "onEnd")

    AsyncFunction("decompressGzip") { (srcPath: String, dstPath: String, expectedSha256: String, maxDecompressedBytes: Int) in
      try Self.gunzipFile(
        srcPath: srcPath,
        dstPath: dstPath,
        expectedSha256: expectedSha256,
        maxDecompressedBytes: maxDecompressedBytes
      )
    }

    AsyncFunction("loadModel") { (asrPath: String, vadPath: String) in
      try self.queue.sync {
        try self.loadModelLocked(asrPath: asrPath, vadPath: vadPath)
      }
    }

    AsyncFunction("unloadModel") {
      self.queue.sync {
        self.abortLocked(emitEnd: false)
        self.unloadModelLocked()
      }
    }

    AsyncFunction("start") { (lang: String) in
      try self.queue.sync {
        try self.startLocked(lang: lang)
      }
    }

    Function("stop") {
      self.queue.async {
        self.stopLocked()
      }
    }

    Function("abort") {
      self.queue.async {
        self.abortLocked(emitEnd: true)
      }
    }

    OnDestroy {
      self.queue.sync {
        self.abortLocked(emitEnd: false)
        self.unloadModelLocked()
      }
    }
  }

  private static func sha256Hex(filePath: String) throws -> String {
    guard let input = FileHandle(forReadingAtPath: filePath) else {
      throw TinyAsrNativeError.integrityFailed("Could not read compressed TinyASR model.")
    }
    defer { try? input.close() }
    var hasher = SHA256()
    while true {
      let chunk = try input.read(upToCount: 64 * 1024) ?? Data()
      if chunk.isEmpty { break }
      hasher.update(data: chunk)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  private static func gunzipFile(
    srcPath: String,
    dstPath: String,
    expectedSha256: String,
    maxDecompressedBytes: Int
  ) throws {
    let cleanExpected = expectedSha256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !cleanExpected.isEmpty, maxDecompressedBytes > 0 else {
      throw TinyAsrNativeError.integrityFailed("Invalid TinyASR integrity parameters.")
    }
    let cleanSrc = srcPath.hasPrefix("file://") ? String(srcPath.dropFirst(7)) : srcPath
    let cleanDst = dstPath.hasPrefix("file://") ? String(dstPath.dropFirst(7)) : dstPath
    let actualSha256 = try sha256Hex(filePath: cleanSrc)
    guard actualSha256 == cleanExpected else {
      throw TinyAsrNativeError.integrityFailed("TinyASR model integrity check failed.")
    }
    guard let gz = gzopen(cleanSrc, "rb") else {
      throw TinyAsrNativeError.gzipFailed("Could not open compressed TinyASR model.")
    }
    defer { gzclose(gz) }
    FileManager.default.createFile(atPath: cleanDst, contents: nil)
    guard let out = FileHandle(forWritingAtPath: cleanDst) else {
      throw TinyAsrNativeError.gzipFailed("Could not write TinyASR model to disk.")
    }
    var succeeded = false
    defer {
      try? out.close()
      if !succeeded {
        try? FileManager.default.removeItem(atPath: cleanDst)
      }
    }
    var buffer = [UInt8](repeating: 0, count: 64 * 1024)
    var totalWritten: Int64 = 0
    let maxBytes = Int64(maxDecompressedBytes)
    while true {
      let readCount = gzread(gz, &buffer, UInt32(buffer.count))
      if readCount < 0 {
        throw TinyAsrNativeError.gzipFailed("Could not decompress TinyASR model.")
      }
      if readCount == 0 { break }
      totalWritten += Int64(readCount)
      if totalWritten > maxBytes {
        throw TinyAsrNativeError.gzipFailed("Decompressed TinyASR model exceeds size limit.")
      }
      try out.write(contentsOf: Data(bytes: buffer, count: Int(readCount)))
    }
    succeeded = true
  }

  private func loadModelLocked(asrPath: String, vadPath: String) throws {
    #if TINYASR_NATIVE_LINKED
    let cleanAsr = asrPath.hasPrefix("file://") ? String(asrPath.dropFirst(7)) : asrPath
    let cleanVad = vadPath.hasPrefix("file://") ? String(vadPath.dropFirst(7)) : vadPath
    if loadedModelPath == cleanAsr, models != nil { return }
    abortLocked(emitEnd: false)
    unloadModelLocked()
    var errBuf = [CChar](repeating: 0, count: 512)
    guard let loaded = tinyasr_load_file(cleanAsr, cleanVad, &errBuf, errBuf.count) else {
      let reason = String(cString: errBuf)
      throw TinyAsrNativeError.engineFailed(reason.isEmpty ? "Could not load TinyASR model." : reason)
    }
    tinyasr_set_parallel_for(loaded, tinyAsrGcdParallelFor, nil, performanceCoreCount())
    models = loaded
    loadedModelPath = cleanAsr
    #else
    throw TinyAsrNativeError.unavailable
    #endif
  }

  private func unloadModelLocked() {
    #if TINYASR_NATIVE_LINKED
    if let loaded = models {
      tinyasr_free(loaded)
      models = nil
    }
    #endif
    loadedModelPath = nil
  }

  private func startLocked(lang: String) throws {
    #if TINYASR_NATIVE_LINKED
    guard let loaded = models else { throw TinyAsrNativeError.modelNotLoaded }
    abortLocked(emitEnd: false)

    var errBuf = [CChar](repeating: 0, count: 512)
    guard let created = tinyasr_session_new(loaded, lang, tinyAsrClock, 4, 0, &errBuf, errBuf.count) else {
      let reason = String(cString: errBuf)
      throw TinyAsrNativeError.engineFailed(reason.isEmpty ? "Could not start TinyASR session." : reason)
    }
    session = created

    let audioSession = AVAudioSession.sharedInstance()
    try audioSession.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetooth])
    try audioSession.setActive(true, options: .notifyOthersOnDeactivation)

    let audioEngine = AVAudioEngine()
    let input = audioEngine.inputNode
    let inputFormat = input.outputFormat(forBus: 0)
    guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
      let format16k = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false),
      let conv = AVAudioConverter(from: inputFormat, to: format16k)
    else {
      tinyasr_session_free(created)
      session = nil
      throw TinyAsrNativeError.engineFailed("Audio capture format is unavailable.")
    }

    targetFormat = format16k
    converter = conv
    engine = audioEngine
    active = true

    input.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { [weak self] buffer, _ in
      guard let self else { return }
      self.queue.async {
        self.processAudioLocked(buffer: buffer)
      }
    }
    audioEngine.prepare()
    try audioEngine.start()
    #else
    throw TinyAsrNativeError.unavailable
    #endif
  }

  #if TINYASR_NATIVE_LINKED
  private func processAudioLocked(buffer: AVAudioPCMBuffer) {
    guard active, let session, let converter, let targetFormat else { return }
    let ratio = targetFormat.sampleRate / buffer.format.sampleRate
    let outFrames = AVAudioFrameCount(max(1, Int(ceil(Double(buffer.frameLength) * ratio))))
    guard let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outFrames) else { return }
    var consumed = false
    var error: NSError?
    converter.convert(to: outBuffer, error: &error) { _, outStatus in
      if consumed {
        outStatus.pointee = .noDataNow
        return nil
      }
      consumed = true
      outStatus.pointee = .haveData
      return buffer
    }
    guard error == nil, let samples = outBuffer.floatChannelData?[0], outBuffer.frameLength > 0 else { return }
    let count = Int(outBuffer.frameLength)
    var sum: Float = 0
    for i in 0..<count {
      let s = samples[i]
      sum += s * s
    }
    let rms = sqrt(sum / Float(count))
    let level = min(1.0, max(0.0, Double(rms) * 8.0))
    sendEvent("onVolume", ["level": level])

    if let jsonPtr = tinyasr_session_push(session, samples, count) {
      let json = String(cString: jsonPtr)
      if json != "[]" && !json.isEmpty {
        sendEvent("onEvents", ["json": json])
      }
    }
  }
  #endif

  private func stopAudioLocked() {
    if let audioEngine = engine {
      audioEngine.inputNode.removeTap(onBus: 0)
      audioEngine.stop()
      engine = nil
    }
    converter = nil
    targetFormat = nil
  }

  private func stopLocked() {
    guard active else { return }
    active = false
    stopAudioLocked()
    #if TINYASR_NATIVE_LINKED
    if let current = session {
      session = nil
      if let jsonPtr = tinyasr_session_finish(current) {
        let json = String(cString: jsonPtr)
        if json != "[]" && !json.isEmpty {
          sendEvent("onEvents", ["json": json])
        }
      }
      tinyasr_session_free(current)
    }
    #endif
    sendEvent("onEnd", [:])
  }

  private func abortLocked(emitEnd: Bool) {
    let wasActive = active
    active = false
    stopAudioLocked()
    #if TINYASR_NATIVE_LINKED
    if let current = session {
      session = nil
      tinyasr_session_free(current)
    }
    #endif
    if emitEnd && wasActive {
      sendEvent("onEnd", [:])
    }
  }
}
