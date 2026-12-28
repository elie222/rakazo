import Darwin
import Foundation

// Single call per child. All stdin commands and stdout events are ASCII lines.
// Never block the engine or retain audio when the parent stops draining its pipe.
signal(SIGPIPE, SIG_IGN)
let flags = fcntl(STDOUT_FILENO, F_GETFL)
guard flags >= 0, fcntl(STDOUT_FILENO, F_SETFL, flags | O_NONBLOCK) >= 0 else { exit(1) }

func writeLine(_ line: String) -> Bool {
  let bytes = Data((line + "\n").utf8)
  return bytes.withUnsafeBytes { write(STDOUT_FILENO, $0.baseAddress, $0.count) == $0.count }
}

func finish(_ error: String?) -> Never {
  session.stop()
  if let error { _ = writeLine("error \(error)") }
  exit(error == nil ? 0 : 1)
}

let session = LiveAudio(
  emit: { event in
    if !writeLine(event) { finish("output") }
  }, finish: finish)
var framer = AudioFramer()
let input = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
input.setEventHandler {
  var bytes = [UInt8](repeating: 0, count: 4096)
  let count = read(STDIN_FILENO, &bytes, bytes.count)
  if count < 0 && errno == EINTR { return }
  if count <= 0 { finish(count == 0 ? nil : "input") }
  if !framer.read(bytes.prefix(count), handle: session.receive) { finish("protocol") }
}
input.resume()
dispatchMain()
