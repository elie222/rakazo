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
  let expand, empty, reply, send, loading, older, open, retry, unread, typing: String
  let attach, remove, sendAsFile, skipped, tooLarge, tooMany: String
}

// The server's upload limits. File types are keyed by extension, including the dot.
struct AttachmentRules: Decodable {
  let types: [String: String]
  let maxBytes, maxCount, imageEdge: Int
  let imageQuality: Double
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
  var files: [String]?
  var overflow: Bool?
  var seq: Int?

  func attachments(in key: ConversationKey) -> [ImageKey] {
    (images ?? []).map {
      ImageKey(botId: key.bot, threadId: key.thread, messageId: id, artifactId: $0)
    }
  }

  static func pictureSlot(_ index: Int) -> String { "picture-\(index)" }
  static func fileSlot(_ index: Int) -> String { "file-\(index)" }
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
    case roster([Bot], Labels, AttachmentRules)
    case toggle(Anchor)
    case restored(String)
    case alert(Anchor, ConversationKey, String, Bool)
    case preview(Transcript)
    case thread(Transcript)
    case image(ImageKey, String?)
    case sent(String, String, Int)
    case uploaded(String, String)
    case error(String, String?, String, older: Bool, imageRefused: Bool)
  }

  let session: String
  let event: Event

  private enum Keys: CodingKey {
    case type, sound, session, bots, labels, anchor, botId, threadId, text, nonce, message, data, older,
      seq, attachments, artifactId, imageRefused
  }

  init(from decoder: Decoder) throws {
    let fields = try decoder.container(keyedBy: Keys.self)
    func string(_ key: Keys) throws -> String { try fields.decode(String.self, forKey: key) }
    session = try string(.session)
    switch try string(.type) {
    case "roster":
      event = .roster(
        try fields.decode([Bot].self, forKey: .bots),
        try fields.decode(Labels.self, forKey: .labels),
        try fields.decode(AttachmentRules.self, forKey: .attachments))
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
    case "uploaded":
      event = .uploaded(try string(.nonce), try string(.artifactId))
    case "error":
      event = .error(
        try string(.botId), try fields.decodeIfPresent(String.self, forKey: .nonce),
        try string(.message),
        older: try fields.decodeIfPresent(Bool.self, forKey: .older) ?? false,
        imageRefused: try fields.decodeIfPresent(Bool.self, forKey: .imageRefused) ?? false)
    default:
      throw DecodingError.dataCorruptedError(
        forKey: .type, in: fields, debugDescription: "Unknown event")
    }
  }
}

struct Action: Encodable {
  enum Kind: String, Encodable { case ready, select, close, attach, send, older, read, open, tray, image }
  let type: Kind
  var session: String?
  var botId: String?
  var threadId: String?
  var messageId: String?
  var artifactId: String?
  var text: String?
  var name: String?
  var data: Data?
  var files: [String]?
  var asFile: Bool?
  var nonce: String?
  var displayedSeq: Int?
  var covered: Bool?
}
