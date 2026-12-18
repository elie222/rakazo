import AVFoundation

/// Records an in-person meeting straight to disk, as one take up to the first interruption. It has
/// an engine of its own because a call's engine processes voices and starts again by itself.
///
/// Used on `queue` only.
final class MeetingRecorder {
  var onBlock: (_ uri: String, _ index: Int) -> Void = { _, _ in }
  var onError: (_ uri: String) -> Void = { _ in }

  private let queue: DispatchQueue
  private var writer: MeetingWriter?
  private var engine: AVAudioEngine?
  private var interruptionObserver: NSObjectProtocol?
  /// A call or system interruption may finalize the file before `stop` asks for it.
  private var interrupted: String?

  init(queue: DispatchQueue) {
    self.queue = queue
  }

  func start(uri: String, sampleRate: Double) throws {
    guard writer == nil else { throw CocoaError(.fileWriteFileExists) }
    let writer = try MeetingWriter(uri: uri, sampleRate: sampleRate)
    do {
      try startEngine(for: writer, sampleRate: sampleRate)
    } catch {
      stopEngine()
      throw error
    }
    self.writer = writer
  }

  func stop(uri: String) throws {
    if interrupted == uri { return }
    guard let writer, writer.uri == uri else { throw CocoaError(.fileWriteUnknown) }
    self.writer = nil
    stopEngine()
    try writer.finish()
  }

  /// Ends the recording early and keeps what is recorded so far.
  func interrupt() {
    guard let writer else { return }
    self.writer = nil
    stopEngine()
    do {
      try writer.finish()
      interrupted = writer.uri
    } catch {
      // `stop` must reject an uncommitted tail, even after an interruption.
      interrupted = nil
    }
    onError(writer.uri)
  }

  private func startEngine(for writer: MeetingWriter, sampleRate: Double) throws {
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(
      .playAndRecord,
      mode: .default,
      options: [.defaultToSpeaker, .allowBluetoothHFP, .allowBluetoothA2DP]
    )
    try session.setPreferredSampleRate(sampleRate)
    try session.setPreferredIOBufferDuration(0.02)
    try session.setActive(true)

    let engine = AVAudioEngine()
    self.engine = engine
    let inputFormat = engine.inputNode.outputFormat(forBus: 0)
    guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
      throw LiveAudioError.noMicrophone
    }
    guard
      let format = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: sampleRate, channels: 1, interleaved: true),
      let converter = AVAudioConverter(from: inputFormat, to: format)
    else { throw LiveAudioError.unsupportedFormat }

    let backlog = MeetingBacklog()
    engine.inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) {
      [weak self] buffer, _ in
      guard let self else { return }
      switch backlog.admit() {
      case .stopped: return
      case .overflow:
        self.queue.async { self.interrupt(writer) }
      case .accepted:
        self.queue.async {
          defer { backlog.release() }
          guard self.writer === writer, let data = pcm16(from: buffer, with: converter) else {
            return
          }
          self.append(data, to: writer)
        }
      }
    }
    interruptionObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.interruptionNotification, object: session, queue: nil
    ) { [weak self] note in
      guard let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
        type == AVAudioSession.InterruptionType.began.rawValue
      else { return }
      self?.queue.async { self?.interrupt(writer) }
    }
    engine.prepare()
    try engine.start()
  }

  private func interrupt(_ ended: MeetingWriter) {
    if writer === ended { interrupt() }
  }

  private func append(_ data: Data, to writer: MeetingWriter) {
    do {
      try writer.append(data) { index in onBlock(writer.uri, index) }
    } catch {
      self.writer = nil
      stopEngine()
      onError(writer.uri)
    }
  }

  private func stopEngine() {
    if let interruptionObserver { NotificationCenter.default.removeObserver(interruptionObserver) }
    interruptionObserver = nil
    engine?.inputNode.removeTap(onBus: 0)
    engine?.stop()
    engine = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }
}
