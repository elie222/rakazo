import Foundation

/// What the reader has done with an open request so far. Only the server decides when it is over.
struct RequestProgress: Equatable {
  let request: Request
  let seen: Date
  var picks: [String] = []
  var detailOpen = false
  // Reported by the card once every line is laid out.
  var detailShown = false
  var sending: [String]?
  var error: String?
}

struct RequestKey: Hashable {
  let conversation: ConversationKey
  let id: String
}

extension Conversation {
  /// A request can slide under a pointer that was about to click something else.
  static let settleTime: TimeInterval = 0.4

  func progress(_ request: Request, in key: ConversationKey) -> RequestProgress? {
    let known = requests[RequestKey(conversation: key, id: request.id)]
    return known?.request == request ? known : nil
  }

  /// Nobody can agree to something they were not shown in full. Refusing is always possible.
  func allows(_ option: Request.Option, of request: Request, in key: ConversationKey) -> Bool {
    guard let progress = progress(request, in: key), progress.sending == nil else { return false }
    return request.approval != true || option.refuses || request.detail == nil
      || progress.detailShown
  }

  func changeRequest(
    _ request: Request, in key: ConversationKey, _ change: (inout RequestProgress) -> Void
  ) {
    guard var next = progress(request, in: key) else { return }
    change(&next)
    let key = RequestKey(conversation: key, id: request.id)
    if requests[key] != next { requests[key] = next }
  }

  func pick(_ option: Request.Option, of request: Request, in key: ConversationKey) {
    guard progress(request, in: key)?.sending == nil else { return }
    changeRequest(request, in: key) { progress in
      if let index = progress.picks.firstIndex(of: option.id) {
        progress.picks.remove(at: index)
      } else {
        progress.picks.append(option.id)
      }
    }
  }

  func answer(_ request: Request, in key: ConversationKey, with ids: [String]) {
    let chosen = (request.options ?? []).filter { ids.contains($0.id) }
    guard stage.subscribed, active.key == key, !chosen.isEmpty,
      chosen.count == 1 || request.multiple == true,
      chosen.allSatisfy({ allows($0, of: request, in: key) }),
      let progress = progress(request, in: key),
      clock().timeIntervalSince(max(progress.seen, revealed)) >= Self.settleTime,
      page(for: active)?.messages.contains(where: { $0.request == request }) == true
    else { return }
    let optionIds = chosen.map(\.id)
    changeRequest(request, in: key) { progress in
      progress.sending = optionIds
      progress.error = nil
    }
    emit(
      Action(
        type: .answer, session: session, botId: key.bot, threadId: key.thread,
        requestId: request.id, optionIds: optionIds))
  }

  func failedAnswer(to id: String, botId: String, message: String) {
    guard let bot = bots.first(where: { $0.id == botId }) else { return }
    let key = RequestKey(conversation: bot.key, id: id)
    requests[key]?.sending = nil
    requests[key]?.error = message
  }

  /// Follow the open requests of a page. A changed request starts over, so nobody agrees to
  /// something that was swapped in under the pointer.
  func trackRequests(of page: Transcript, live: Bool) {
    let shown = page.messages.compactMap(\.request)
    var next = requests.filter { key, progress in
      guard key.conversation == page.key else { return true }
      guard let current = shown.last(where: { $0.id == key.id }) else { return !live }
      return current == progress.request
    }
    for request in shown where request.options != nil {
      let key = RequestKey(conversation: page.key, id: request.id)
      if next[key] == nil { next[key] = RequestProgress(request: request, seen: clock()) }
    }
    if next != requests { requests = next }
  }
}
