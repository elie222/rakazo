// Compile with Composer.swift, Conversation.swift, MenuFlight.swift, PanelSwipe.swift and Protocol.swift on macOS 26+.
import SwiftUI

let labels = Labels(
  expand: "Expand", empty: "Empty", reply: "Reply", send: "Send", loading: "Loading",
  older: "Older", open: "Open", retry: "Retry", unread: "Unread", typing: "Working",
  attach: "Attach", remove: "Remove", sendAsFile: "Send as file", skipped: "Skipped {items}",
  tooLarge: "{name} (large)", tooMany: "{name} (max)")
let limits = AttachmentRules(
  types: [".png": "image/png", ".pdf": "application/pdf"], maxBytes: 100, maxCount: 3,
  imageEdge: 1600, imageQuality: 0.7)
extension Conversation {
  convenience init(
    session: String, bots: [Bot], labels: Labels, emit: @escaping (Action) -> Void
  ) {
    self.init(session: session, bots: bots, labels: labels, rules: limits, emit: emit)
  }
  func roster(_ list: [Bot], labels: Labels) { roster(list, labels: labels, rules: rules) }
}
let bots = ["First", "Second", "Last"].map {
  Bot(id: $0, name: $0, unread: false, icon: nil, threadId: $0.lowercased() + "-chat")
}
var actions: [Action] = []
let chat = Conversation(session: "test", bots: bots, labels: labels) { actions.append($0) }
let swipe = chat.swipe

// A direct click uses the same track in both directions. The portrait should
// already be turning into the mark while it is still travelling back.
var previous = MenuFlight(visible: 1, expanded: 1)
precondition(previous.travel == 1 && previous.portrait(logo: false) == 1)
for step in (0..<60).reversed() {
  let t = CGFloat(step) / 60
  let pose = MenuFlight(visible: t, expanded: t)
  precondition(pose.travel <= previous.travel && previous.travel - pose.travel < 0.03)
  precondition(pose.portrait(logo: false) <= previous.portrait(logo: false))
  previous = pose
}
precondition(previous.travel == 0 && previous.portrait(logo: false) == 0)
let returning = MenuFlight(visible: 0.4, expanded: 0.4)
precondition(returning.travel > 0.2 && returning.portrait(logo: false) < 0.85)
// Growth leads translation. A spring can settle vertically without lateral drift.
precondition((returning.size - 18) / 22 > returning.travel)
let settling = MenuFlight(visible: 1.04, expanded: 1.04)
precondition(settling.travel > 1 && settling.travel <= 1.045 && settling.sideways == 1)
precondition(settling.size > 40 && settling.size < 41 && settling.portrait(logo: false) == 1)
let preview = MenuFlight(visible: 1, expanded: 0)
precondition(preview.travel == 0 && preview.portrait(logo: false) == 1)
// The handoff must never wait out a full dismiss animation after a deep swipe.
let shortClose = PanelDrag.expand.flight(distance: 40)
let fullClose = PanelDrag.expand.flight(distance: 92)
precondition(!shortClose.atTray && shortClose.remainingCloseTime < MenuFlight.closeTime)
precondition(fullClose.atTray && fullClose.remainingCloseTime == 0)
let landing = MenuFlight(visible: 0.03, expanded: 0.03)
precondition(landing.atTray && landing.travel == 0 && landing.size == 18 && landing.sideways == 0)
precondition(landing.portrait(logo: false) == 0 && landing.sheet == 0)
precondition(MenuFlight(visible: 1, expanded: 0.0001).expansion == 0)
precondition(MenuFlight(visible: 1, expanded: 0.9999).expansion == 1)

// Scrub the entire range from both ends. The summary must clear the space
// before the portrait leaves the menu and the other bots appear.
let source = CGRect(x: 12, y: 32, width: 165, height: 35)
let destination = CGRect(x: 14, y: 390, width: 165, height: 35)
var previousY = source.minY
for step in 0...100 {
  let travel = PanelDrag.travel / 1.65
  let distance = CGFloat(step) * travel / 100
  let up = PanelDrag.collapse.flight(distance: distance)
  let down = PanelDrag.expand.flight(distance: distance - travel)
  precondition(abs(up.height - down.height) < 0.001)
  precondition(abs(up.travel - down.travel) < 0.001)
  precondition(up.summary == 0 || (up.row == 0 && up.arrow == 0 && up.travel < 0.12))

  // The visible scroll viewport also moves. Its offset must be applied once.
  let row = destination.offsetBy(
    dx: (up.width - MenuFlight.chatWidth) / 2, dy: up.height - up.chatHeight)
  let frame = up.bubbleFrame(from: source, to: row)
  precondition(abs(frame.minY - down.bubbleFrame(from: source, to: row).minY) < 0.001)
  if step == 0 { precondition(frame == destination) }
  if step == 100 { precondition(frame == source) }
  if step > 0 { precondition(frame.minY < previousY && previousY - frame.minY < 4) }
  previousY = frame.minY
  if up.expansion > 0.3 {
    let replyBeforeUser = row.offsetBy(dx: 0, dy: -65)
    precondition(
      up.bubbleFrame(from: source, to: replyBeforeUser).maxY <= replyBeforeUser.maxY + 0.001)
  }
}

func snapshot(_ seq: Int) -> Transcript {
  Transcript(
    botId: bots[1].id, threadId: "second-chat",
    messages: [Message(id: "stream", text: "Reply", outgoing: false)], displayedSeq: seq,
    running: true, canSend: true, hasMore: false)
}

// A preview must not start a subscription, move focus or mark messages read.
chat.notify(botId: bots[1].id, threadId: bots[1].threadId, text: "New reply")
precondition(chat.stage == .pending && chat.focusRequest == 0 && actions.isEmpty)
chat.measureSummary(158, for: chat.active.key, loaded: false)
chat.hoverPreview()
precondition(chat.stage == .pending && chat.flight.visible == 0)
chat.preload(
  Transcript(
    botId: chat.active.id, threadId: chat.active.threadId, messages: [], displayedSeq: nil,
    running: false, canSend: false, hasMore: false))
chat.measureSummary(158, for: chat.active.key, loaded: true)
precondition(chat.stage == .preview && !chat.showsTranscript)
precondition(chat.flight.height == 158 && chat.flight.composer == 0)
chat.hoverPreview()
precondition(chat.flight.height == 158 + MenuFlight.minReplyHeight - MenuFlight.minPreviewHeight)
let first = snapshot(1)
chat.receive(first)
chat.read(first)
chat.notify(botId: bots[0].id, threadId: bots[0].threadId, text: "Another reply")
precondition(chat.active.id == bots[1].id && actions.map(\.type) == [.select])

// A bottom marker from a previous streaming frame cannot acknowledge the new frame.
chat.present(.chat)
precondition(chat.flight.height == MenuFlight.maxHeight && chat.flight.summary == 0)
chat.measureSummary(MenuFlight.minPreviewHeight, for: chat.active.key, loaded: true)
let next = snapshot(2)
chat.receive(next)
chat.read(first)
chat.read(next)
chat.read(next)
precondition(actions.map(\.type) == [.select, .read] && actions.last?.displayedSeq == 2)

let field = chat.binding(next.key)
field.wrappedValue = "Draft"
chat.send(next.key)
chat.send(next.key)
precondition(actions.filter { $0.type == .send }.count == 1)
let nonce = actions.last!.nonce!
precondition(field.wrappedValue.isEmpty && chat.rows(for: next).messages.last?.text == "Draft")
chat.failed(botId: next.botId, nonce: nonce, message: "Offline")
precondition(field.wrappedValue == "Draft" && chat.rows(for: next).messages.count == 1)
precondition(chat.departure == nil)
chat.send(next.key)
precondition(actions.last?.nonce == nonce && chat.draft(next.key).pending)

// Overdrag stops at each end. A late reply cannot switch chats or clear another draft.
@MainActor func slide(_ dx: CGFloat) {
  precondition(
    swipe.move(CGSize(width: dx, height: 0), over: .header, chat: chat))
  precondition(swipe.finish(chat))
}
slide(-1000)
precondition(swipe.position == 2 && chat.index == 2)
chat.receive(next)
precondition(chat.thread == nil)
let other = bots[2].key
chat.binding(other).wrappedValue = "Keep me"
precondition(chat.departure == nil)
chat.sent(botId: next.botId, nonce: nonce, seq: 3)
precondition(field.wrappedValue.isEmpty && chat.draft(other).text == "Keep me")
slide(1000)
precondition(swipe.position == 0 && chat.index == 0)

// A short scrub no longer skips a bot. Keep the scroll indicator hidden
// through the drag and the spring, including when a drag reverses to zero.
let scrub = CGSize(width: -PanelSwipe.pitch * 2, height: 0)
precondition(swipe.move(scrub, over: .header, chat: chat))
if !chat.reduceMotion { precondition(swipe.position == 1) }
precondition(swipe.finish(chat) && chat.index == 1)
precondition(swipe.switchingBots(at: 0.85, selected: chat.index))
precondition(!swipe.switchingBots(at: 1, selected: chat.index))
precondition(swipe.move(scrub, over: .header, chat: chat))
precondition(
  swipe.move(
    CGSize(width: -scrub.width, height: 0), over: .header, chat: chat))
precondition(swipe.switchingBots(at: 1, selected: chat.index))
precondition(swipe.finish(chat) && chat.index == 1)
slide(100)

// One page follows the finger, while the strip travels only one avatar pitch.
let beforeDrag = actions.count
let halfPage = CGSize(width: -PanelSwipe.pageWidth / 2, height: 3)
precondition(swipe.move(halfPage, over: .history, chat: chat))
if !chat.reduceMotion {
  precondition(chat.flight.position == 0.5 && chat.flight.expansion == 1)
}
precondition(
  swipe.move(CGSize(width: 146, height: 0), over: .history, chat: chat))
precondition(swipe.finish(chat) && chat.index == 0 && actions.count == beforeDrag)
precondition(swipe.move(halfPage, over: .history, chat: chat))
precondition(swipe.finish(chat, cancelled: true) && chat.index == 0)
precondition(
  swipe.move(CGSize(width: -850, height: 0), over: .background, chat: chat))
precondition(swipe.finish(chat) && chat.index == 1)
precondition(chat.thread == nil && chat.page(for: bots[1])?.key == next.key)
let beforeRefresh = actions.count
chat.read(next)
chat.older(next)
chat.send(next.key)
precondition(actions.count == beforeRefresh)

// Returning to a cached page can precede both its scroll reset and its live
// snapshot. The neighboring page's bottom marker must not steal the gesture.
let upward = CGSize(width: 0, height: -65)
swipe.setAtBottom(false, for: next.key)
slide(100)
precondition(swipe.move(upward, over: .history, chat: chat))
precondition(swipe.finish(chat, cancelled: true))
slide(-100)
precondition(chat.thread == nil && chat.page(for: chat.active)?.key == next.key)
swipe.setAtBottom(true, for: chat.bots[0].key)
precondition(!swipe.move(upward, over: .history, chat: chat))
// Reaching the bottom mid-scroll should never dismiss the conversation.
chat.receive(next)
swipe.setAtBottom(true, for: next.key)
precondition(!swipe.move(upward, over: .history, chat: chat))
precondition(!swipe.finish(chat) && chat.stage == .chat)
precondition(swipe.move(upward, over: .history, chat: chat))
precondition(swipe.finish(chat, cancelled: true))

precondition(swipe.move(halfPage, over: .history, chat: chat))
precondition(swipe.finish(chat) && chat.index == 2)
var rotated = bots
rotated[1].threadId = "new-thread"
chat.roster(rotated, labels: labels)
precondition(chat.page(for: bots[1]) == nil && chat.rows(for: next).messages.count == 1)
chat.present(.chat, bot: rotated[1])
chat.receive(next)
precondition(chat.thread == nil)

// Two identical submissions, first receipt before the subscription and then
// the opposite order. Each owns exactly one row, even in an empty thread.
let sender = Conversation(session: "send", bots: bots, labels: labels) { actions.append($0) }
func saved(_ count: Int) -> Transcript {
  let rows = (0..<count).map { Message(id: "row-\($0)", text: "Hi", outgoing: true, seq: $0) }
  return Transcript(
    botId: bots[0].id, threadId: bots[0].threadId, messages: rows, displayedSeq: rows.last?.seq,
    running: false, canSend: true, hasMore: false)
}
// Only the active subscription can supply rows omitted from a streaming update.
do {
  let live = Conversation(session: "stream", bots: bots, labels: labels) { _ in }
  let base = saved(1)
  var append = saved(2)
  append.retained = 1
  append.messages.removeFirst()
  live.present(.chat)
  live.receive(append)
  precondition(live.thread == nil)
  live.receive(base)
  live.receive(append)
  precondition(live.thread == saved(2))
  append.messages[0] = Message(id: "row-1", text: "Edited", outgoing: false, images: ["photo"])
  live.receive(append)
  precondition(live.thread?.messages == base.messages + append.messages)

  let status = Transcript(
    botId: base.botId, threadId: base.threadId, messages: [], displayedSeq: base.displayedSeq,
    running: true, canSend: false, hasMore: true, retained: 1)
  live.receive(status)
  precondition(live.thread?.messages == base.messages && live.thread?.canSend == false)
  live.older(live.thread!)
  precondition(live.loadingOlder)
  live.receive(status)
  precondition(!live.loadingOlder)
  live.failed(botId: base.botId, message: "Offline")
  live.receive(status)
  precondition(live.error == nil)
  append.retained = 2
  live.receive(append)
  precondition(live.thread?.messages == base.messages)
  live.present(.chat, bot: bots[1])
  live.present(.chat, bot: bots[0])
  live.receive(status)
  precondition(live.page(for: bots[0]) != nil && live.thread == nil)
}

let empty = saved(0)
sender.present(.chat)
sender.receive(empty)
let input = sender.binding(empty.key)
let edge = String(repeating: "😄", count: Draft.limit / 2)
input.wrappedValue = edge + "x"
precondition(
  !sender.draft(empty.key).canSubmit && sender.draft(empty.key).length == Draft.limit + 1)
input.wrappedValue = " " + edge + "\n"
precondition(sender.draft(empty.key).canSubmit && sender.draft(empty.key).trimmed == edge)
input.wrappedValue = " \n "
precondition(!sender.draft(empty.key).canSubmit)
input.wrappedValue = "  Hi  "
sender.send(empty.key)
precondition(
  sender.rows(for: empty).messages.map(\.text) == ["Hi"] && sender.thread?.messages.isEmpty == true)
let firstNonce = actions.last!.nonce!
sender.sent(botId: empty.botId, nonce: firstNonce, seq: 0)
sender.finishSend()
precondition(sender.rows(for: empty).messages.count == 1 && sender.draft(empty.key).text.isEmpty)
sender.present(.reply)
input.wrappedValue = "Hi"
sender.send(empty.key)
let secondNonce = actions.last!.nonce!
sender.failed(botId: empty.botId, nonce: firstNonce, message: "Late error")
sender.sent(botId: empty.botId, nonce: firstNonce, seq: 0)
precondition(sender.draft(empty.key).pending)
precondition(sender.stage == .chat && sender.rows(for: empty).messages.count == 2)
sender.receive(saved(1))
let pair = sender.rows(for: saved(1)).messages
precondition(pair.count == 2 && pair[0].id == "row-0" && pair[1].id != pair[0].id)
sender.receive(saved(2))
precondition(sender.rows(for: saved(2)).messages.map(\.id) == ["row-0", "row-1"])
if !sender.reduceMotion {
  precondition(sender.rows(for: saved(2)).sendingID == "row-1")
  precondition(sender.preview(for: bots[0]).message?.id != "row-1")
}
sender.sent(botId: empty.botId, nonce: secondNonce, seq: 1)
sender.finishSend()
precondition(sender.preview(for: bots[0]).message?.id == "row-1")
precondition(sender.rows(for: empty).messages.isEmpty)
sender.measureSummary(2000, for: empty.key, loaded: true)
precondition(sender.flight.height == MenuFlight.maxHeight)
sender.measureSummary(MenuFlight.minPreviewHeight, for: empty.key, loaded: true)
precondition(sender.flight.height == MenuFlight.maxHeight)

// Releasing a partial drag, then immediately reversing it, must settle
// the header and the sheet together even with no intermediate render.
@MainActor func vertical(_ dy: CGFloat, to stage: Stage, cancelled: Bool = false) {
  precondition(
    swipe.move(CGSize(width: 0, height: dy), over: .header, chat: chat))
  precondition(swipe.finish(chat, cancelled: cancelled))
  precondition(chat.stage == stage && swipe.flight == nil)
  precondition(chat.flight.visible == (stage.visible ? 1 : 0))
  precondition(chat.flight.expansion == (stage == .chat ? 1 : 0))
}
vertical(-119, to: .reply)
precondition(
  chat.flight.summary == 1 && chat.flight.row == 0
    && chat.flight.height == MenuFlight.minReplyHeight)
vertical(126, to: .chat)
precondition(
  chat.flight.summary == 0 && chat.flight.row == 1 && chat.flight.height == MenuFlight.maxHeight)
vertical(-241, to: .chat, cancelled: true)
vertical(-65, to: .reply)
vertical(59, to: .chat)
vertical(-65, to: .reply)
vertical(-65, to: .hidden)
precondition(actions.last?.type == .close)
chat.present(.chat)
vertical(-314, to: .hidden)
precondition(actions.last?.type == .close)

// Fast switches keep the destination visible, without authorizing a write from a preview.
let pages = (0..<5).map { n in
  Bot(
    id: "b\(n)", name: "Chat \(n)", unread: true, icon: nil,
    threadId: "t\(n)", preview: "Latest \(n)")
}
// Windowed slots keep their original indices. An unread update may borrow
// the old artwork but a replacement conversation must not inherit it.
do {
  var portraits = pages
  portraits[2].icon = "portrait"
  portraits[2].photo = true
  let strip = Conversation(session: "roster", bots: portraits, labels: labels) { _ in }
  let middle = strip.botWindow(around: 2.25, radius: 1.5)
  precondition(middle.map(\.offset) == [1, 2, 3] && middle.first?.element.id == pages[1].id)
  precondition(strip.botWindow(around: -0.3, radius: 1.5).map(\.offset) == [0, 1])
  precondition(strip.botWindow(around: 4.3, radius: 1.5).map(\.offset) == [3, 4])
  var changed = pages
  changed[2] = Bot(id: "b2", name: "Updated", unread: false, reuseIcon: true, threadId: "t2")
  strip.roster(changed, labels: labels)
  let bot = strip.bots[2]
  precondition(!bot.unread && bot.name == "Updated" && bot.icon == "portrait" && bot.photo == true)
  changed[2].threadId = "replacement"
  strip.roster(changed, labels: labels)
  precondition(strip.bots[2].icon == nil && strip.bots[2].photo == nil)
}

let deck = Conversation(session: "switch", bots: pages, labels: labels) { actions.append($0) }
func page(_ i: Int, live: Bool = false) -> Transcript {
  Transcript(
    botId: pages[i].id, threadId: pages[i].threadId,
    messages: [Message(id: "r", text: live ? "New" : "Preview", outgoing: false)],
    displayedSeq: live ? 10 : nil, running: false, canSend: live, hasMore: false)
}
deck.present(.chat, bot: pages[2])
deck.preload(page(1))
deck.preload(page(3))
deck.preload(page(4))
precondition(deck.page(for: pages[4]) == nil)
deck.receive(page(2, live: true))
for i in [3, 2, 1, 2, 3] {
  deck.present(.chat, bot: pages[i])
  precondition(deck.thread == nil && deck.page(for: pages[i])?.botId == pages[i].id)
  let count = actions.count
  deck.read(page(i))
  deck.older(page(i))
  deck.binding(page(i).key).wrappedValue = "Draft"
  deck.send(page(i).key)
  precondition(actions.count == count)
}
deck.receive(page(3, live: true))
deck.preload(page(3))
precondition(deck.page(for: pages[3])?.messages.first?.text == "New")
deck.present(.chat, bot: pages[0])
precondition(deck.preview(for: pages[0]).text == "Latest 0" && deck.thread == nil)
var renewed = pages
renewed[1].threadId = "replacement"
renewed[2].preview = "Updated"
deck.roster(renewed, labels: labels)
deck.preload(page(1))
precondition(deck.page(for: renewed[1]) == nil && deck.page(for: renewed[2]) == nil)
deck.dismiss()
deck.preload(page(1))
precondition(deck.page(for: pages[3]) == nil)

// A delayed tap or layout callback for a replaced conversation must not
// switch the new roster back to the old thread or carry over its height.
deck.roster(pages, labels: labels)
deck.measureSummary(220, for: pages[1].key, loaded: false)
deck.roster(renewed, labels: labels)
let beforeStaleTap = actions.count
deck.present(.chat, bot: pages[1])
precondition(deck.stage == .hidden && actions.count == beforeStaleTap)
deck.measureSummary(240, for: pages[1].key, loaded: false)
deck.notify(botId: renewed[1].id, threadId: renewed[1].threadId, text: "New conversation")
precondition(deck.active.key == renewed[1].key && deck.flight.height == MenuFlight.minPreviewHeight)
deck.roster(renewed.reversed(), labels: labels)
precondition(deck.active.key == renewed[1].key && deck.index == 3 && deck.swipe.position == 3)
deck.dismiss()
deck.roster(renewed, labels: labels)

// A large image may arrive after another page is already on screen.
// Only request live, visible images, one at a time and once per open panel.
let illustrated = Transcript(
  botId: "b0", threadId: "t0",
  messages: [Message(id: "m", text: "", outgoing: false, images: ["first", "second"])],
  displayedSeq: 7, running: false, canSend: true, hasMore: false)
let photo = ImageKey(botId: "b0", threadId: "t0", messageId: "m", artifactId: "first")
let otherPhoto = ImageKey(botId: "b0", threadId: "t0", messageId: "m", artifactId: "second")
deck.present(.chat, bot: renewed[0])
deck.preload(illustrated)
precondition(deck.page(for: renewed[0]) == nil)
deck.displayImage(photo, visible: true)
precondition(actions.last?.type == .select)
deck.receive(illustrated)
deck.displayImage(photo, visible: true)
deck.displayImage(photo, visible: true)
deck.displayImage(otherPhoto, visible: true)
precondition(actions.filter { $0.type == .image }.map(\.artifactId) == ["first"])
deck.receiveImage(photo, data: "thumbnail")
precondition(actions.last?.artifactId == "second" && deck.source(for: photo) == "thumbnail")
deck.present(.chat, bot: renewed[1])
deck.receiveImage(otherPhoto, data: "late")
precondition(deck.source(for: otherPhoto) == nil)
deck.present(.chat, bot: renewed[0])
deck.receive(illustrated)
deck.displayImage(photo, visible: true)
precondition(actions.last?.type == .select)
deck.displayImage(otherPhoto, visible: true)
deck.receiveImage(otherPhoto, data: nil)
precondition(deck.source(for: otherPhoto) == "")
deck.dismiss()
precondition(deck.source(for: photo) == nil)

// A stopped subscription never completes its in-flight image. On Retry the
// same rows can become visible before the replacement subscription is ready.
do {
  var requests: [Action] = []
  let retry = Conversation(session: "retry", bots: pages, labels: labels) { requests.append($0) }
  retry.present(.chat)
  retry.receive(illustrated)
  retry.read(illustrated)
  retry.displayImage(photo, visible: true)
  retry.displayImage(otherPhoto, visible: true)
  retry.failed(botId: illustrated.botId, message: "Unavailable")
  retry.displayImage(photo, visible: false)
  retry.displayImage(otherPhoto, visible: false)
  retry.requestThread()
  retry.displayImage(photo, visible: true)
  precondition(requests.map(\.type) == [.select, .read, .image, .select])
  retry.receive(illustrated)
  retry.read(illustrated)
  retry.displayImage(photo, visible: true)
  retry.displayImage(otherPhoto, visible: true)
  precondition(requests.map(\.type) == [.select, .read, .image, .select, .image])
  precondition(requests.last?.artifactId == "first")
  retry.receiveImage(photo, data: "restored")
  precondition(retry.source(for: photo) == "restored" && requests.last?.artifactId == "second")
}

// A scroll can reach the alert before hover does. Only the selected page is live.
// A neighboring measurement must not resize the resting alert, even after a reversal.
let compact = Conversation(session: "compact", bots: pages, labels: labels) { actions.append($0) }
compact.notify(botId: "b1", threadId: "t1", text: "Notice")
compact.preload(
  Transcript(
    botId: "b1", threadId: "t1", messages: [], displayedSeq: nil, running: false, canSend: false,
    hasMore: false))
compact.measureSummary(MenuFlight.minPreviewHeight, for: pages[1].key, loaded: true)
compact.measureSummary(178, for: pages[2].key, loaded: false)
precondition(compact.flight.height == MenuFlight.minPreviewHeight)
precondition(compact.preview(for: pages[1]).text == "Notice")
precondition(compact.preview(for: pages[2]).text == "Latest 2")
let beforeCompactSwipe = actions.count
let compactSwipe = compact.swipe
precondition(compactSwipe.move(halfPage, over: .header, chat: compact))
precondition(compact.stage == .reply && compact.index == 1)
if !compact.reduceMotion {
  precondition(compactSwipe.position == 1.5 && compact.flight.expansion == 0)
  precondition(
    compact.flight.height > MenuFlight.minReplyHeight + 50
      && compact.flight.height < MenuFlight.minReplyHeight + 100)
}
precondition(compactSwipe.finish(compact, cancelled: true))
precondition(compact.index == 1 && compact.flight.height == MenuFlight.minReplyHeight)
precondition(compactSwipe.move(halfPage, over: .background, chat: compact))
precondition(compactSwipe.finish(compact) && compact.index == 2)
precondition(compact.flight.height == MenuFlight.minReplyHeight + 100)
precondition(actions.dropFirst(beforeCompactSwipe).map(\.botId) == ["b1", "b2"])
let sameText = Transcript(
  botId: "b2", threadId: "t2",
  messages: [
    Message(id: "old", text: "Reply", outgoing: false),
    Message(id: "latest", text: "Reply", outgoing: false),
    Message(id: "question", text: "Next", outgoing: true),
  ], displayedSeq: 3, running: false, canSend: true, hasMore: false)
compact.receive(sameText)
precondition(
  compact.preview(for: pages[2]).message?.id == "question"
    && compact.preview(for: pages[2]).text == "Next")
compact.present(.chat)
precondition(compact.flight.expansion == 1 && compact.flight.height == MenuFlight.maxHeight)

// Reopening keeps the last rendered transcript in place, but none of the
// live permissions, while the server revalidates it.
compact.dismiss()
compact.toggle()
precondition(compact.thread == nil && actions.last?.type == .select)
precondition(compact.page(for: pages[2])?.messages.last?.id == "question")
let reopening = actions.count
compact.read(sameText)
compact.binding(sameText.key).wrappedValue = "Pending"
compact.send(sameText.key)
precondition(actions.count == reopening)
compact.dismiss()
compact.toggle()
precondition(compact.page(for: pages[2])?.messages.count == 3)
compact.receive(sameText)
compact.dismiss()
compact.roster(renewed, labels: labels)
precondition(compact.page(for: renewed[2]) == nil)
compact.toggle()
compact.receive(sameText)
compact.dismiss()
compact.notify(botId: "b2", threadId: "t2", text: "Just arrived")
precondition(
  compact.page(for: renewed[2]) == nil && compact.preview(for: renewed[2]).text == "Just arrived")
// A pending or visible notification cannot expose or overwrite the draft.
// Entering the same conversation restores it.
let privateDraft = compact.binding(sameText.key)
precondition(privateDraft.wrappedValue.isEmpty)
compact.measureSummary(900, for: sameText.key, loaded: false)
precondition(compact.showsTranscript && privateDraft.wrappedValue.isEmpty)
privateDraft.wrappedValue = "Late edit"
compact.hoverPreview()
precondition(privateDraft.wrappedValue == "Pending")
compact.dismiss()

// A notification body is only the initial fallback. The full preview already
// contains history when a click beats the live subscription.
let notice = Conversation(session: "notice", bots: pages, labels: labels) { actions.append($0) }
let longText = String(repeating: "向前走。\n", count: 6600) + "终点🌏"
let noticePage = Transcript(
  botId: "b0", threadId: "t0",
  messages: [
    Message(id: "ask", text: "Previous", outgoing: true),
    Message(id: "answer", text: longText, outgoing: false),
  ],
  displayedSeq: nil, running: false, canSend: false, hasMore: false)
let beforeAlert = actions.count
notice.notify(botId: "b0", threadId: "t0", text: "Short")
notice.measureSummary(98, for: pages[0].key, loaded: false)
notice.measureSummary(700, for: pages[1].key, loaded: false)
precondition(notice.stage == .pending)
notice.preload(page(1))
notice.preload(noticePage)
precondition(notice.page(for: pages[1]) == nil && notice.preview(for: pages[0]).text == longText)
// Fit the entire panel, including a possible reply field. A large notice
// uses the full presentation without gaining any live conversation rights.
notice.availableHeight = 900
let limit = MenuFlight.maxHeight - (MenuFlight.minReplyHeight - MenuFlight.minPreviewHeight)
notice.measureSummary(limit, for: pages[0].key, loaded: true)
precondition(notice.stage == .preview && !notice.showsTranscript && notice.flight.height == limit)
notice.measureSummary(limit + 1, for: pages[0].key, loaded: true)
precondition(notice.showsTranscript && notice.stage == .preview)
precondition(notice.flight.height == MenuFlight.maxHeight && notice.focusRequest == 0)
notice.availableHeight = 375
notice.measureSummary(20000, for: pages[0].key, loaded: true)
precondition(notice.flight.height == 375 && notice.flight.expansion == 1)
notice.read(noticePage)
notice.older(noticePage)
precondition(actions.count == beforeAlert && notice.thread == nil)
precondition(
  !notice.swipe.move(
    CGSize(width: 0, height: 28), over: .history, chat: notice))
precondition(!notice.swipe.finish(notice))
precondition(
  notice.stage == .chat && actions.last?.type == .select && actions.last?.threadId == "t0")
precondition(notice.page(for: pages[0])?.messages.first?.id == "ask")
precondition(notice.flight.height == notice.availableHeight)
notice.read(noticePage)
precondition(actions.count == beforeAlert + 1)
// At the bottom an upward swipe skips the impossible compact stop, even
// after a cancelled gesture. Ordinary messages still use all three stops.
for cancel in [true, false] {
  precondition(notice.swipe.move(upward, over: .history, chat: notice))
  if !notice.reduceMotion {
    precondition(notice.flight.expansion == 1 && notice.flight.visible < 1)
  }
  precondition(notice.swipe.finish(notice, cancelled: cancel))
  precondition(notice.stage == (cancel ? .chat : .hidden))
}
notice.availableHeight = 600

// Hovering a tall notification keeps the full layout and arms the composer
// once. Only an explicit interaction with the chat can acknowledge the row.
notice.notify(botId: "b0", threadId: "t0", text: "Long reply")
notice.preload(noticePage)
notice.measureSummary(limit + 1, for: pages[0].key, loaded: true)
let beforeHover = actions.count
notice.hoverPreview()
notice.hoverPreview()
let liveNotice = page(0, live: true)
notice.receive(liveNotice)
notice.read(liveNotice)
precondition(notice.stage == .reply && notice.showsTranscript)
precondition(notice.thread?.canSend == true && notice.focusRequest == 0)
precondition(actions.dropFirst(beforeHover).map(\.type) == [.select])
notice.present(.chat)
notice.read(liveNotice)
precondition(actions.dropFirst(beforeHover).map(\.type) == [.select, .read])
notice.dismiss()

// Image-only arrivals replace the old notice even before hover. A new alert
// for the same thread may replace a completed read-only preview.
notice.notify(botId: "b0", threadId: "t0", text: "Image")
notice.preload(noticePage)
let photoOnly = Transcript(
  botId: "b0", threadId: "t0", messages: illustrated.messages, displayedSeq: nil, running: false,
  canSend: false, hasMore: false)
notice.preload(photoOnly)
notice.measureSummary(180 + MenuFlight.previewInsets, for: pages[0].key, loaded: true)
precondition(notice.stage == .preview && !notice.showsTranscript)
precondition(notice.preview(for: pages[0]).text.isEmpty)
notice.displayImage(photo, visible: true)
precondition(actions.last?.type == .image && actions.last?.artifactId == "first")
notice.present(.reply)
notice.receiveImage(photo, data: "late")
precondition(notice.source(for: photo) == nil && notice.thread == nil)
notice.swipe.previewAtBottom = false
precondition(
  !notice.swipe.move(upward, over: .preview, chat: notice))
notice.swipe.previewAtBottom = true
precondition(
  !notice.swipe.move(upward, over: .preview, chat: notice))
precondition(!notice.swipe.finish(notice) && notice.stage == .reply)
notice.dismiss()

// A changed thread must not inherit a pending private notification or its
// field editor, including while the first authenticated read is in flight.
var shared = pages
shared[0].threadId = "shared"
for state in [Stage.pending, .preview, .reply, .chat] {
  notice.roster(pages, labels: labels)
  notice.notify(botId: "b0", threadId: "t0", text: "Private")
  if state == .preview { notice.measureSummary(900, for: pages[0].key, loaded: false) }
  if state.subscribed { notice.present(state) }
  precondition(notice.stage == state)
  if state == .chat { notice.receive(illustrated) }
  let editor = notice.binding(pages[0].key)
  editor.wrappedValue = "Private draft"
  notice.roster(shared, labels: labels)
  let afterRotation = actions.count
  notice.notify(botId: "b0", threadId: "t0", text: "Late")
  notice.receive(illustrated)
  editor.wrappedValue = "Late edit"
  notice.send(shared[0].key)
  precondition(notice.stage == .hidden && notice.thread == nil && actions.count == afterRotation)
  precondition(
    notice.preview(for: shared[0]).text == shared[0].preview && editor.wrappedValue.isEmpty)
}

let firstTurn = Transcript(
  botId: "b0", threadId: "shared", messages: [Message(id: "zero", text: "First", outgoing: false)],
  displayedSeq: 0, running: false, canSend: true, hasMore: true)
notice.toggle()
notice.receive(firstTurn)
let beforeRead = actions.count
notice.read(firstTurn)
notice.read(firstTurn)
precondition(actions.count == beforeRead + 1 && actions.last?.displayedSeq == 0)
notice.older(firstTurn)
notice.failed(botId: "b0", message: "Retry", older: true)
precondition(notice.thread?.key == firstTurn.key && notice.error == nil && notice.olderError != nil)
notice.older(firstTurn)
precondition(notice.olderError == nil && actions.last?.type == .older)
notice.dismiss()

// Some notification events have no corresponding transcript message.
let noticeText = "Review pending"
notice.notify(botId: "b0", threadId: "shared", text: noticeText)
for messages in [[], firstTurn.messages] {
  notice.preload(
    Transcript(
      botId: "b0", threadId: "shared", messages: messages, displayedSeq: nil,
      running: false, canSend: false, hasMore: false, separateNotice: true))
  if messages.isEmpty {
    precondition(notice.preview(for: shared[0]).text == noticeText)
  } else {
    notice.measureSummary(900, for: shared[0].key, loaded: true)
    precondition(notice.stage == .preview && !notice.showsTranscript)
    precondition(notice.preview(for: shared[0]).notice == noticeText)
    precondition(notice.preview(for: shared[0]).text == "First")
  }
}
notice.dismiss()

// A closed panel keeps its last page mounted, and neighbors sit beside the open
// one. Neither may keep animating a reply that is still in progress.
do {
  let panel = Conversation(session: "idle", bots: bots, labels: labels) { _ in }
  let working = snapshot(1)
  panel.present(.chat, bot: bots[1])
  panel.receive(working)
  precondition(panel.isReading(working.key))
  panel.present(.chat, bot: bots[0])
  precondition(!panel.isReading(working.key))
  panel.present(.chat, bot: bots[1])
  panel.dismiss()
  precondition(panel.page(for: bots[1])?.running == true && !panel.isReading(working.key))
}

// A page mounts only the messages its reader can reach soon, however long they are.
do {
  let short = (0..<200).map { Message(id: "s\($0)", text: "Hi", outgoing: false) }
  let long = Message(id: "long", text: String(repeating: "word ", count: 2000), outgoing: false)
  let rows = TranscriptRows(messages: short + [long])
  let latest = rows.start(before: rows.messages.count)
  precondition(latest == 200)
  let earlier = rows.start(before: latest)
  precondition(earlier < latest && latest - earlier < 40 && rows.start(before: 3) == 0)
}

// Clicking the icon focuses the reply field at once. Text typed before the
// conversation loads stays in the draft, but it cannot be sent yet.
do {
  var sent: [Action] = []
  let panel = Conversation(session: "focus", bots: bots, labels: labels) { sent.append($0) }
  panel.toggle()
  precondition(panel.stage == .chat && panel.focusRequest == 1)
  panel.binding(bots[0].key).wrappedValue = "Early"
  panel.send(bots[0].key)
  precondition(panel.draft(bots[0].key).text == "Early" && !sent.contains { $0.type == .send })
}

// Attachments belong to one draft. They travel ahead of their message, survive
// a failed send and disappear once it is accepted.
do {
  var sent: [Action] = []
  let panel = Conversation(session: "files", bots: bots, labels: labels) { sent.append($0) }
  let page = snapshot(1)
  let key = page.key
  let pixel = CGContext(
    data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    .makeImage()!
  let picture = Attachment(name: "chart.png", data: Data([1]), thumbnail: pixel)
  let report = Attachment(name: "report.pdf", data: Data([2]), thumbnail: nil)
  func sends() -> [Action] { sent.filter { $0.type == .send } }

  // A resting composer adds no height. Files push the page up, within its limits.
  panel.present(.reply, bot: bots[1])
  panel.receive(page)
  let resting = panel.flight.height
  precondition(panel.canAttach(key) && panel.flight.composerGrowth == 0)

  // Return can beat the files it should carry.
  panel.beginReading(key)
  panel.send(key)
  precondition(sends().isEmpty)
  panel.finishReading(key, files: [report, picture], skipped: [])
  precondition(sends().count == 1 && sent.suffix(3).map(\.type) == [.attach, .attach, .send])
  precondition(sends()[0].files == [report.id, picture.id] && sends()[0].text == "")
  precondition(sent.suffix(3).first?.data == report.data && panel.stage == .chat)
  precondition(panel.draft(key).attachments.isEmpty && !panel.canAttach(key))
  let local = panel.rows(for: page).messages.last!
  precondition(local.images == [picture.id] && local.files == ["report.pdf"])

  // The stored picture has another ID. It reuses the copy that was sent.
  panel.uploaded(nonce: picture.id, artifactId: "stored")
  precondition(panel.preview("stored") != nil)
  let nonce = sends()[0].nonce!
  panel.failed(botId: key.bot, nonce: nonce, message: "No images", imageRefused: true)
  precondition(panel.draft(key).attachments.count == 2 && panel.draft(key).imageRefused)
  precondition(panel.flight.composerGrowth == MenuFlight.attachmentRow)
  panel.send(key, asFile: true)
  precondition(sends().count == 2 && sends()[1].nonce == nonce && sends()[1].asFile == true)

  // Only an echo with the same attachments stands in for the local row.
  var echo = snapshot(2)
  echo.messages.append(Message(id: "text", text: "", outgoing: true, files: ["report.pdf"], seq: 2))
  precondition(panel.rows(for: echo).awaitingEcho)
  echo.messages[1].images = ["stored"]
  precondition(!panel.rows(for: echo).awaitingEcho && panel.rows(for: echo).messages.count == 2)
  panel.sent(botId: key.bot, nonce: nonce, seq: 2)
  precondition(panel.draft(key).files.isEmpty && panel.flight.composerGrowth == 0)

  // Name what was left out, and don't send without it.
  panel.beginReading(key)
  panel.send(key)
  let more = (1...4).map { Attachment(name: "\($0).pdf", data: Data([3]), thumbnail: nil) }
  panel.finishReading(key, files: more, skipped: ["notes.key"])
  precondition(panel.draft(key).attachments.count == 3 && sends().count == 2)
  precondition(panel.notice(key) == "Skipped notes.key, 4.pdf (max)")
  panel.binding(key).wrappedValue = "Text"
  precondition(panel.notice(key) == nil && panel.draft(key).attachments.count == 3)

  // The compact panel grows by the same amount, and another draft stays its own.
  panel.present(.reply)
  precondition(panel.flight.height == resting + MenuFlight.attachmentRow)
  precondition(panel.flight.composerInset == MenuFlight.composerInset + MenuFlight.attachmentRow)
  panel.present(.reply, bot: bots[0])
  precondition(panel.draft(bots[0].key).attachments.isEmpty && panel.flight.composerGrowth == 0)
  panel.present(.reply, bot: bots[1])
  for file in more.prefix(3) { panel.detach(file.id, from: key) }
  precondition(panel.draft(key).text == "Text" && panel.flight.height == resting)
}
