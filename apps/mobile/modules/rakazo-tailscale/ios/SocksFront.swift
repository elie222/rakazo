import Foundation
import Network
import Security

/// A SOCKS5 proxy on 127.0.0.1 that the app's own URLSessions and WebViews are configured with for
/// `*.ts.net` names. Sessions read their proxy once, when they are created, so the port and
/// credentials are fixed at launch.
///
/// The front listens from launch on and carries every ts.net connection the app opens: over the
/// tailnet while the device runs, otherwise directly, as the system would. Sessions keep their
/// connections open for reuse, so when the device starts or stops the front closes the
/// connections that took the other way; the sessions then reconnect, through the front, the new
/// way. Without that, a session keeps using a connection it opened before (for example through
/// a system VPN that has been turned off since) until the app is restarted. While the port is closed (iOS
/// can reclaim a suspended app's socket) the system connects directly (`allowFailover`).
final class SocksFront {
  typealias Dialer = (_ host: String, _ port: UInt16) throws -> Int32

  let username: String
  let password: String
  let port: UInt16
  private let queue = DispatchQueue(label: "rakazo.tailscale.socks")
  private let dialer: Dialer
  private var listener: NWListener?
  private var listenerReady = false
  private var relistenDelay = 0.25
  private var viaTailnet = false
  private var relays: [ObjectIdentifier: Relay] = [:]

  init(dialer: @escaping Dialer) throws {
    self.dialer = dialer
    username = try SocksFront.randomToken()
    password = try SocksFront.randomToken()
    port = try SocksFront.freeLoopbackPort()
    queue.async { self.listen() }
  }

  /// Which way new connections go. Closes the open connections that went the other way.
  func setRoute(viaTailnet: Bool) {
    queue.async {
      self.viaTailnet = viaTailnet
      for relay in self.relays.values where relay.viaTailnet != viaTailnet { relay.close() }
    }
  }

  /// Checks the port when the app returns: iOS may have reclaimed it while the app was
  /// suspended, without always saying so. Reopens it if it no longer answers.
  func resume() {
    queue.async {
      guard self.listenerReady, let port = NWEndpoint.Port(rawValue: self.port) else {
        return self.relisten(after: 0)
      }
      let probe = NWConnection(host: "127.0.0.1", port: port, using: .tcp)
      var done = false
      let finish = { (alive: Bool) in
        guard !done else { return }
        done = true
        probe.cancel()
        if !alive { self.relisten(after: 0) }
      }
      probe.stateUpdateHandler = { state in
        switch state {
        case .ready: finish(true)
        case .failed, .waiting: finish(false)
        default: break
        }
      }
      probe.start(queue: self.queue)
      self.queue.asyncAfter(deadline: .now() + 2) { finish(false) }
    }
  }

  private func listen() {
    listener?.cancel()
    listener = nil
    listenerReady = false
    let parameters = NWParameters.tcp
    parameters.allowLocalEndpointReuse = true
    parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port)!)
    guard let listener = try? NWListener(using: parameters) else {
      relistenDelay = min(relistenDelay * 2, 5)
      return relisten(after: relistenDelay)
    }
    listener.stateUpdateHandler = { [weak self, weak listener] state in
      guard let self, let listener, self.listener === listener else { return }
      switch state {
      case .ready:
        self.listenerReady = true
        self.relistenDelay = 0.25
      case .failed, .waiting:
        // A reclaimed or refused socket: listen again rather than leave the port closed.
        self.listenerReady = false
        self.relisten(after: self.relistenDelay)
        self.relistenDelay = min(self.relistenDelay * 2, 5)
      default:
        break
      }
    }
    listener.newConnectionHandler = { [weak self] connection in
      self?.accept(connection)
    }
    listener.start(queue: queue)
    self.listener = listener
  }

  private var relistenPending = false
  private func relisten(after delay: Double) {
    guard !relistenPending else { return }
    relistenPending = true
    listener?.cancel()
    listener = nil
    listenerReady = false
    queue.asyncAfter(deadline: .now() + delay) {
      self.relistenPending = false
      if self.listener == nil { self.listen() }
    }
  }

  // MARK: SOCKS5 (RFC 1928) with username/password authentication (RFC 1929)

  private func accept(_ client: NWConnection) {
    client.start(queue: queue)
    read(client, 2) { header in
      guard header[0] == 5 else { return client.cancel() }
      self.read(client, Int(header[1])) { methods in
        guard methods.contains(2) else {
          return client.send(content: Data([5, 0xFF]), completion: .contentProcessed { _ in client.cancel() })
        }
        client.send(content: Data([5, 2]), completion: .idempotent)
        self.authenticate(client)
      }
    }
  }

  private func authenticate(_ client: NWConnection) {
    read(client, 2) { header in
      self.read(client, Int(header[1]) + 1) { userAndLength in
        let user = userAndLength.prefix(userAndLength.count - 1)
        self.read(client, Int(userAndLength.last ?? 0)) { pass in
          guard header[0] == 1,
                SocksFront.same(user, Data(self.username.utf8)),
                SocksFront.same(pass, Data(self.password.utf8))
          else {
            return client.send(content: Data([1, 1]), completion: .contentProcessed { _ in client.cancel() })
          }
          client.send(content: Data([1, 0]), completion: .idempotent)
          self.request(client)
        }
      }
    }
  }

  private func request(_ client: NWConnection) {
    read(client, 4) { header in
      guard header[0] == 5, header[1] == 1 else { return self.reply(client, 7) }
      let readPort: (String) -> Void = { host in
        self.read(client, 2) { portBytes in
          self.connect(client, host: host, port: UInt16(portBytes[0]) << 8 | UInt16(portBytes[1]))
        }
      }
      switch header[3] {
      case 1:
        self.read(client, 4) { readPort($0.map(String.init).joined(separator: ".")) }
      case 3:
        self.read(client, 1) { length in
          self.read(client, Int(length[0])) { readPort(String(decoding: $0, as: UTF8.self)) }
        }
      case 4:
        self.read(client, 16) { bytes in
          readPort(IPv6Address(Data(bytes)).map { "\($0)" } ?? "")
        }
      default:
        self.reply(client, 8)
      }
    }
  }

  private func connect(_ client: NWConnection, host: String, port: UInt16) {
    if viaTailnet {
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          let socket = try self.dialer(host, port)
          self.queue.async { self.relay(client, SocketUpstream(socket, queue: self.queue), viaTailnet: true) }
        } catch {
          self.queue.async { self.reply(client, 4) }
        }
      }
    } else {
      DirectUpstream.open(host: host, port: port, queue: queue) { upstream in
        guard let upstream else { return self.reply(client, 4) }
        self.relay(client, upstream, viaTailnet: false)
      }
    }
  }

  private func relay(_ client: NWConnection, _ upstream: Upstream, viaTailnet: Bool) {
    let relay = Relay(client: client, upstream: upstream, viaTailnet: viaTailnet)
    let id = ObjectIdentifier(relay)
    relay.onClose = { [weak self] in self?.relays[id] = nil }
    relays[id] = relay
    // The device started or stopped while this connection was being set up.
    guard viaTailnet == self.viaTailnet else { return relay.close() }
    client.send(content: Data([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]), completion: .idempotent)
    func clientToUpstream() {
      client.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, isComplete, error in
        if let data, !data.isEmpty {
          upstream.send(data) { ok in ok ? clientToUpstream() : relay.close() }
        } else if isComplete || error != nil {
          relay.close()
        } else {
          clientToUpstream()
        }
      }
    }
    // Reads on only once the client has taken the bytes read so far, so a client that reads
    // slowly doesn't make the app hold the rest of a large response in memory.
    func upstreamToClient() {
      var unsent = 0
      var readAgain = false
      upstream.read({ data in
        unsent += 1
        client.send(content: data, completion: .contentProcessed { error in
          if error != nil { return relay.close() }
          unsent -= 1
          if unsent == 0 && readAgain { upstreamToClient() }
        })
      }, done: { ended in
        // Ends the client's stream after the bytes already queued for it, so the last ones arrive.
        if ended {
          return client.send(content: nil, contentContext: .finalMessage, isComplete: true,
                             completion: .contentProcessed { _ in relay.close() })
        }
        if unsent == 0 { upstreamToClient() } else { readAgain = true }
      })
    }
    upstreamToClient()
    clientToUpstream()
  }

  private func reply(_ client: NWConnection, _ code: UInt8) {
    client.send(content: Data([5, code, 0, 1, 0, 0, 0, 0, 0, 0]), completion: .contentProcessed { _ in client.cancel() })
  }

  private func read(_ connection: NWConnection, _ count: Int, _ next: @escaping ([UInt8]) -> Void) {
    guard count > 0 else { return next([]) }
    connection.receive(minimumIncompleteLength: count, maximumLength: count) { data, _, _, _ in
      guard let data, data.count == count else { return connection.cancel() }
      next([UInt8](data))
    }
  }

  // MARK: helpers

  private static func same<A: Collection, B: Collection>(_ a: A, _ b: B) -> Bool where A.Element == UInt8, B.Element == UInt8 {
    guard a.count == b.count else { return false }
    return zip(a, b).reduce(0) { $0 | ($1.0 ^ $1.1) } == 0
  }

  /// Throws rather than return a token anyone could guess; the app then sets no proxy at all.
  private static func randomToken() throws -> String {
    var bytes = [UInt8](repeating: 0, count: 24)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
      throw POSIXError(.EIO)
    }
    return bytes.map { String(format: "%02x", $0) }.joined()
  }

  private static func freeLoopbackPort() throws -> UInt16 {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw POSIXError(.EMFILE) }
    defer { Darwin.close(fd) }
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    addr.sin_port = 0
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    let bound = withUnsafeMutablePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        bind(fd, $0, length) == 0 && getsockname(fd, $0, &length) == 0
      }
    }
    guard bound else { throw POSIXError(.EADDRINUSE) }
    return UInt16(bigEndian: addr.sin_port)
  }
}

/// One relayed connection; on `queue`, so the network callbacks can share it.
private final class Relay: @unchecked Sendable {
  let client: NWConnection
  let upstream: Upstream
  let viaTailnet: Bool
  var onClose: (() -> Void)?
  private var closed = false

  init(client: NWConnection, upstream: Upstream, viaTailnet: Bool) {
    self.client = client
    self.upstream = upstream
    self.viaTailnet = viaTailnet
  }

  func close() {
    guard !closed else { return }
    closed = true
    client.cancel()
    upstream.close()
    onClose?()
    onClose = nil
  }
}

private protocol Upstream: AnyObject {
  func send(_ data: Data, completion: @escaping (Bool) -> Void)
  /// Reads up to `readSize` bytes: `chunk` for each piece as it arrives, then `done` once, with
  /// whether the stream has ended.
  func read(_ chunk: @escaping (Data) -> Void, done: @escaping (_ ended: Bool) -> Void)
  func close()
}

private let readSize = 65536

/// A direct connection, made the way the system would make it without the proxy.
private final class DirectUpstream: Upstream {
  private let connection: NWConnection

  private init(_ connection: NWConnection) {
    self.connection = connection
  }

  static func open(host: String, port: UInt16, queue: DispatchQueue, completion: @escaping (DirectUpstream?) -> Void) {
    guard let endpointPort = NWEndpoint.Port(rawValue: port) else { return completion(nil) }
    let tcp = NWProtocolTCP.Options()
    tcp.connectionTimeout = 30
    let connection = NWConnection(host: NWEndpoint.Host(host), port: endpointPort, using: NWParameters(tls: nil, tcp: tcp))
    var finished = false
    connection.stateUpdateHandler = { state in
      guard !finished else { return }
      switch state {
      case .ready:
        finished = true
        completion(DirectUpstream(connection))
      case .failed, .waiting, .cancelled:
        // `waiting`: no route now (offline, or a name that does not resolve), as a direct
        // connection would fail.
        finished = true
        connection.cancel()
        completion(nil)
      default:
        break
      }
    }
    connection.start(queue: queue)
  }

  func send(_ data: Data, completion: @escaping (Bool) -> Void) {
    connection.send(content: data, completion: .contentProcessed { error in completion(error == nil) })
  }

  func read(_ chunk: @escaping (Data) -> Void, done: @escaping (_ ended: Bool) -> Void) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: readSize) { data, _, isComplete, error in
      if let data, !data.isEmpty { chunk(data) }
      done(isComplete || error != nil)
    }
  }

  func close() { connection.cancel() }
}

/// A socket from `tailscale_dial`.
private final class SocketUpstream: Upstream {
  private let channel: DispatchIO
  private let queue: DispatchQueue

  init(_ socket: Int32, queue: DispatchQueue) {
    self.queue = queue
    channel = DispatchIO(type: .stream, fileDescriptor: socket, queue: queue) { _ in Darwin.close(socket) }
    channel.setLimit(lowWater: 1)
  }

  func send(_ data: Data, completion: @escaping (Bool) -> Void) {
    let bytes = data.withUnsafeBytes { DispatchData(bytes: $0) }
    channel.write(offset: 0, data: bytes, queue: queue) { done, _, error in
      if error != 0 { completion(false) } else if done { completion(true) }
    }
  }

  func read(_ chunk: @escaping (Data) -> Void, done: @escaping (_ ended: Bool) -> Void) {
    var total = 0
    var finished = false
    channel.read(offset: 0, length: readSize, queue: queue) { complete, data, error in
      if let data, !data.isEmpty {
        total += data.count
        chunk(Data(data))
      }
      // A read that completes short has reached the end of the stream.
      if (complete || error != 0) && !finished {
        finished = true
        done(error != 0 || total < readSize)
      }
    }
  }

  func close() { channel.close(flags: .stop) }
}
