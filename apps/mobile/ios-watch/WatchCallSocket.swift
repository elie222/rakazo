import Foundation

/// A WebSocket straight from the watch to the server. Each has a session of its own, so a new
/// attempt never waits on the connection that failed.
@MainActor
final class WatchCallURLSocket: NSObject, WatchCallSocket, URLSessionWebSocketDelegate {
  var onOpen: (() -> Void)?
  var onText: ((String) -> Void)?
  var onClose: ((Int?) -> Void)?
  private(set) var isOpen = false
  private(set) var unsentBytes = 0

  private var session: URLSession?
  private var task: URLSessionWebSocketTask?

  init(_ request: URLRequest) {
    super.init()
    let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: .main)
    let task = session.webSocketTask(with: request)
    // A call that comes back gets all it missed at once.
    task.maximumMessageSize = 4 * 1024 * 1024
    self.session = session
    self.task = task
    task.resume()
    receive(on: task)
  }

  func send(_ text: String) {
    guard let task else { return }
    let bytes = text.utf8.count
    unsentBytes += bytes
    task.send(.string(text)) { [weak self] _ in
      Task { @MainActor in self?.unsentBytes -= bytes }
    }
  }

  func close(code: Int) {
    guard let task else { return }
    isOpen = false
    self.task = nil
    task.cancel(with: URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .invalid, reason: nil)
    // Lets what was sent last, such as `end`, still go out.
    session?.finishTasksAndInvalidate()
    session = nil
  }

  private func receive(on task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          guard let self, self.task === task, case .success(let message) = result else { return }
          if case .string(let text) = message { self.onText?(text) }
          self.receive(on: task)
        }
      }
    }
  }

  private func closed(_ task: URLSessionTask, status: Int? = nil) {
    guard self.task === task else { return }
    isOpen = false
    self.task = nil
    session?.finishTasksAndInvalidate()
    session = nil
    onClose?(status)
  }

  nonisolated func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol: String?
  ) {
    MainActor.assumeIsolated {
      guard task === webSocketTask else { return }
      isOpen = true
      onOpen?()
    }
  }

  nonisolated func urlSession(
    _ session: URLSession, webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?
  ) {
    MainActor.assumeIsolated { closed(webSocketTask) }
  }

  nonisolated func urlSession(
    _ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?
  ) {
    let status = (task.response as? HTTPURLResponse)?.statusCode
    MainActor.assumeIsolated { closed(task, status: status == 101 ? nil : status) }
  }

  /// Never forward the credential or an access proxy's headers to a redirect destination.
  nonisolated func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
