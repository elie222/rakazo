import Foundation

// Mirrors mini-chat/protocol.ts. The main process adds the tray bounds in Electron points.
struct Anchor: Codable, Equatable {
  let x, y, width, height: CGFloat
  var iconSlotWidth: CGFloat?

  func frame(primaryTop: CGFloat) -> CGRect {
    CGRect(x: x, y: primaryTop - y - height, width: width, height: height)
  }
}

struct Labels: Decodable {
  let expand, empty, reply, send, loading, older, open, retry, unread, typing, more: String
}

// A bot can switch between private and shared conversations.
struct ConversationKey: Hashable {
  let bot, thread: String
}

struct Bot: Decodable, Identifiable {
  let id, name: String
  let unread: Bool
  var icon: String?
  var reuseIcon: Bool?
  var photo: Bool?
  var logo: Bool?
  var threadId: String
  var preview: String?
  var updatedAt: String?
  var key: ConversationKey { ConversationKey(bot: id, thread: threadId) }
}

struct Message: Decodable, Identifiable, Equatable {
  let id, text: String
  let outgoing: Bool
  var images: [String]?
  var overflow: Bool?
  var seq: Int?
  var request: Request?

  func attachments(in key: ConversationKey) -> [ImageKey] {
    (images ?? []).map {
      ImageKey(botId: key.bot, threadId: key.thread, messageId: id, artifactId: $0)
    }
  }
}

struct Request: Decodable, Equatable {
  struct Option: Decodable, Equatable, Identifiable {
    let id, label: String
    var refuses: Bool { id == "deny" }
  }
  struct Outcome: Decodable, Equatable {
    let text: String
    let accepted: Bool
  }
  let id, title: String
  var detail: String?
  var code: Bool?
  var approval: Bool?
  var multiple: Bool?
  // Absent once it is settled.
  var options: [Option]?
  var outcome: Outcome?
}

struct ImageKey: Hashable, Decodable {
  let botId, threadId, messageId, artifactId: String
  var conversation: ConversationKey { ConversationKey(bot: botId, thread: threadId) }
}

struct Transcript: Decodable, Equatable {
  let botId, threadId: String
  var messages: [Message]
  let displayedSeq: Int?
  let running, canSend, hasMore: Bool
  var separateNotice: Bool?
  var retained: Int?

  var key: ConversationKey { ConversationKey(bot: botId, thread: threadId) }

  func contains(_ image: ImageKey) -> Bool {
    image.conversation == key
      && messages.contains {
        $0.id == image.messageId && $0.images?.contains(image.artifactId) == true
      }
  }
}

struct Update: Decodable {
  enum Event {
    case roster([Bot], Labels)
    case toggle(Anchor)
    case restored(String)
    case alert(Anchor, ConversationKey, String, Bool)
    case preview(Transcript)
    case thread(Transcript)
    case image(ImageKey, String?)
    case sent(String, String, Int)
    case error(String, String?, String, Bool, String?)
  }

  let session: String
  let event: Event

  private enum Keys: CodingKey {
    case type, sound, session, bots, labels, anchor, botId, threadId, text, nonce, message, data, older,
      seq, requestId
  }

  init(from decoder: Decoder) throws {
    let fields = try decoder.container(keyedBy: Keys.self)
    func string(_ key: Keys) throws -> String { try fields.decode(String.self, forKey: key) }
    session = try string(.session)
    switch try string(.type) {
    case "roster":
      event = .roster(
        try fields.decode([Bot].self, forKey: .bots),
        try fields.decode(Labels.self, forKey: .labels))
    case "toggle":
      event = .toggle(try fields.decode(Anchor.self, forKey: .anchor))
    case "restored":
      event = .restored(try string(.nonce))
    case "alert":
      event = .alert(
        try fields.decode(Anchor.self, forKey: .anchor),
        ConversationKey(bot: try string(.botId), thread: try string(.threadId)), try string(.text), try fields.decode(Bool.self, forKey: .sound))
    case "preview":
      event = .preview(try Transcript(from: decoder))
    case "thread":
      event = .thread(try Transcript(from: decoder))
    case "image":
      event = .image(
        try ImageKey(from: decoder), try fields.decodeIfPresent(String.self, forKey: .data))
    case "sent":
      event = .sent(
        try string(.botId), try string(.nonce), try fields.decode(Int.self, forKey: .seq))
    case "error":
      event = .error(
        try string(.botId), try fields.decodeIfPresent(String.self, forKey: .nonce),
        try string(.message), try fields.decodeIfPresent(Bool.self, forKey: .older) ?? false,
        try fields.decodeIfPresent(String.self, forKey: .requestId))
    default:
      throw DecodingError.dataCorruptedError(
        forKey: .type, in: fields, debugDescription: "Unknown event")
    }
  }
}

struct Action: Encodable {
  enum Kind: String, Encodable { case ready, select, close, send, answer, older, read, open, tray, image }
  let type: Kind
  var session: String?
  var botId: String?
  var threadId: String?
  var messageId: String?
  var artifactId: String?
  var text: String?
  var nonce: String?
  var displayedSeq: Int?
  var covered: Bool?
  var requestId: String?
  var optionIds: [String]?
}
