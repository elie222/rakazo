import Foundation

struct Draft {
  static let limit = 32_000
  let text: String
  let trimmed: String
  let length: Int
  enum State {
    case editing
    case sending(String)
    case failed(nonce: String, error: String)
  }
  var state = State.editing
  var pending: Bool {
    if case .sending = state { return true }
    return false
  }
  var error: String? {
    if case .failed(_, let error) = state { return error }
    return nil
  }
  var input: String { pending ? "" : text }
  var canSubmit: Bool { !pending && (1...Self.limit).contains(length) }

  // The editor, buttons and animated overlay read the same draft many times.
  init(_ text: String = "") {
    self.text = text
    trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    length = trimmed.utf16.count
  }
}

struct TranscriptRows {
  var messages: [Message]
  var sendingID: String?
  var awaitingEcho = false

  // The start of a stretch that fills the panel about twice. The length of the
  // text stands in for its height, plus the bubble around it.
  func start(before end: Int) -> Int {
    var index = end
    var length = 0
    while index > 0 && length < 2000 {
      index -= 1
      length += messages[index].text.utf8.count + 80
    }
    return index
  }
}

struct Departure {
  let message: Message
  let preview: Message?
  let wasRunning: Bool
  let start = Date.now

  var nonce: String { message.id }
}

// A conversation can have several accepted messages awaiting the subscription,
// but only the last one can still be waiting for its send receipt.
struct Composer {
  private(set) var draft = Draft()
  private var outgoing: [Message] = []
  private var afterSeq = -1
  private(set) var departure: Departure?

  mutating func edit(_ value: String) {
    guard !draft.pending, draft.text != value else { return }
    draft = Draft(value)
  }

  mutating func submit(in thread: Transcript, animate: Bool) -> Message? {
    guard draft.canSubmit else { return nil }
    finishSend(through: thread.displayedSeq)
    let nonce: String
    switch draft.state {
    case .editing: nonce = UUID().uuidString
    case .failed(let previous, _): nonce = previous
    case .sending: return nil
    }
    let message = Message(id: nonce, text: draft.trimmed, outgoing: true)
    if animate {
      departure = Departure(
        message: message, preview: rows(for: thread).messages.last, wasRunning: thread.running)
    }
    draft.state = .sending(nonce)
    afterSeq = max(thread.displayedSeq ?? -1, outgoing.last?.seq ?? -1)
    outgoing.append(message)
    return message
  }

  mutating func sent(nonce: String, seq: Int, displayedSeq: Int?) -> Bool {
    guard case .sending(nonce) = draft.state else { return false }
    outgoing[outgoing.count - 1].seq = seq
    draft = Draft()
    reconcile(through: displayedSeq)
    return true
  }

  mutating func failed(nonce: String, message: String) {
    guard case .sending(nonce) = draft.state else { return }
    outgoing.removeLast()
    departure = nil
    draft.state = .failed(nonce: nonce, error: message)
  }

  mutating func finishSend(through seq: Int?) {
    departure = nil
    reconcile(through: seq)
  }

  mutating func reconcile(through seq: Int?) {
    guard let seq else { return }
    outgoing.removeAll { message in
      guard let accepted = message.seq else { return false }
      return message.id != departure?.nonce && accepted <= seq
    }
  }

  // An echo can win the race with its receipt. A text match suppresses a
  // duplicate for display only and never settles a send or removes a retry.
  func rows(for page: Transcript) -> TranscriptRows {
    var rows = TranscriptRows(messages: page.messages)
    for local in outgoing {
      let saved = page.messages.first { message in
        guard message.outgoing, let seq = message.seq else { return false }
        if let accepted = local.seq { return seq == accepted }
        return seq > afterSeq && message.images == nil && message.text == local.text
      }
      if saved == nil { rows.messages.append(local) }
      if departure?.nonce == local.id { rows.sendingID = saved?.id ?? local.id }
      rows.awaitingEcho = saved == nil
    }
    return rows
  }
}
