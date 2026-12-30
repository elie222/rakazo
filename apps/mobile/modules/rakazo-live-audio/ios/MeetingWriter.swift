import Foundation

/// Owned by the audio queue so disk commits continue while React is suspended.
final class MeetingWriter {
  let uri: String
  private let folder: URL
  private let blockBytes: Int
  private var pending = Data()
  private var index = 0

  private static func root() throws -> URL {
    try FileManager.default.url(
      for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: false
    ).appendingPathComponent("meetings").resolvingSymlinksInPath()
  }

  static func prepareStorage() throws {
    var directory = try root()
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try directory.setResourceValues(values)
  }

  init(uri: String, sampleRate: Double) throws {
    let root = try Self.root()
    guard let url = URL(string: uri), url.isFileURL,
      url.resolvingSymlinksInPath().path.hasPrefix(root.path + "/"),
      FileManager.default.fileExists(atPath: url.appendingPathComponent("meeting.json").path),
      sampleRate >= 1, sampleRate <= 192000
    else { throw CocoaError(.fileWriteInvalidFileName) }
    self.uri = uri
    folder = url
    blockBytes = Int(sampleRate) * 2
  }

  func append(_ data: Data, committed: (Int) -> Void) throws {
    pending.append(data)
    while pending.count >= blockBytes {
      try write(blockBytes)
      committed(index - 1)
    }
  }

  func finish() throws {
    if !pending.isEmpty { try write(pending.count) }
  }

  private func write(_ count: Int) throws {
    let file = folder.appendingPathComponent("\(index).pcm")
    guard !FileManager.default.fileExists(atPath: file.path) else {
      throw CocoaError(.fileWriteFileExists)
    }
    try pending.prefix(count).write(
      to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    pending.removeFirst(count)
    index += 1
  }
}

/// Bound retained tap buffers while disk writes stall. Once a gap occurs, finish
/// the contiguous prefix and signal interruption instead of splicing audio.
final class MeetingBacklog {
  enum Admission { case accepted, overflow, stopped }

  private let lock = NSLock()
  private var pending = 0
  private var stopped = false

  func admit() -> Admission {
    lock.lock()
    defer { lock.unlock() }
    if stopped { return .stopped }
    if pending >= 64 {
      stopped = true
      return .overflow
    }
    pending += 1
    return .accepted
  }

  func release() {
    lock.lock()
    pending -= 1
    lock.unlock()
  }
}
