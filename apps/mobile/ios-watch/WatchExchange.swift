import Foundation

struct WatchChat: Codable, Identifiable, Hashable {
  let kind: Kind
  let id: String
  let name: String
  /// The Space the chat lives in, where its requests go. Absent from a relay that lists one Space.
  var spaceId: String?

  enum Kind: String, Codable {
    case bot, group

    var targetKey: String { self == .bot ? "botId" : "groupId" }
  }
}

/// A chat as the list shows it. Requests name the chat alone, so they stay small.
struct WatchChatRow: Codable, Identifiable {
  let chat: WatchChat
  let preview: String
  let updatedAt: String
  var color: String?
  var avatar: Data?
  /// The name of the chat's Space, so the list can group chats by Space.
  var space: String?

  var id: String { chat.id }
}

struct WatchBot: Codable {
  let id: String
  let name: String
  var color: String?
  /// The name of the bot's Space, so the face editor can tell bots of the same name apart.
  var space: String?
  var spaceId: String?
  /// Names the bot's picture, when it has one, so the watch can keep a sharp copy for its face
  /// until the picture changes.
  var picture: String?
}

struct WatchRequest: Codable {
  /// `wait` answers once the chat may have changed, so the watch hears replies while the
  /// iPhone app is suspended and cannot publish a revision.
  enum Action: String, Codable { case chats, thread, wait, send, answer, transcribe, picture, callAccess }
  let action: Action
  var scope: UUID?
  var chat: WatchChat?
  var includeVoiceStatus: Bool?
  var text: String?
  var nonce: UUID?
  var messageId: String?
  var prompt: WatchPrompt?
  /// A recording travels in parts that each fit one message; the nonce names the recording.
  var audio: Data?
  var part: Int?
  var parts: Int?
  /// For `picture`: the bot whose picture a complication shows.
  var bot: String?
  var pictureKey: String?
}

struct WatchReply: Codable {
  var scope: UUID?
  var chats: [WatchChatRow]?
  /// The open bots the watch face can offer; the chat list may leave older ones out.
  var bots: [WatchBot]?
  var messages: [WatchMessage]?
  var botWorking: Bool?
  /// Whether the server can turn a recording into text; nil when it could not say.
  var transcribe: Bool?
  /// The Space whose bots take live calls, empty when none do; nil when it could not say.
  var liveSpace: String?
  var callAccess: WatchCallAccess?
  var text: String?
  /// For `wait`: the chat may have changed. Absent when the wait ran out first.
  var changed: Bool?
  /// For `picture`: the bot's picture at the size of the largest complication.
  var picture: Data?
  var error: WatchFailure?
}

/// What the watch needs to open a live call without the iPhone, kept in its Keychain.
struct WatchCallAccess: Codable, Equatable {
  /// The sign-in, server and Space it belongs to, as `WatchContext.callIdentity` names them.
  let identity: String
  /// Bound to the resolved Space even when the phone has no explicit selection.
  let filingIdentity: String
  let apiBase: String
  /// Opens live calls in one Space and nothing else.
  let credential: String
  let spaceId: String
  let expiresAt: String
  /// The headers the user set for this server, such as an access proxy's; sent to no other.
  let headers: [String: String]
}

/// Keys of the application context the iPhone publishes.
enum WatchContext {
  static let chatRevision = "chatRevision"
  static let rosterRevision = "rosterRevision"
  static let identityRevision = "identityRevision"
  /// Same for as long as the sign-in, server and Space are; empty when signed out, absent when
  /// the iPhone cannot tell yet.
  static let callIdentity = "callIdentity"
}

/// A live call that ended on the watch, which the iPhone files in the chat when it is back.
struct WatchEndedCall: Codable {
  let identity: String
  let spaceId: String
  let botId: String
  let callId: String
  let durationSeconds: Int

  static let key = "endedCall"
}

enum WatchFailure: String, Codable, Error {
  case unlockPhone, signIn, consent, unavailable, reload, rejected, sendRejected
  case sendUnconfirmed, answerUnconfirmed, noVoice, voiceFailed, voiceAccount
  /// Raised on the watch itself, never by the iPhone.
  case microphone
}

struct WatchMessage: Codable, Identifiable {
  let id: String
  let fromUser: Bool
  /// Who wrote it, when that is someone other than the user in a group.
  var author: String?
  let text: String
  let prompt: WatchPrompt?
}

struct WatchPrompt: Codable, Equatable {
  struct Option: Codable, Identifiable, Equatable {
    let id: String
    let label: String
    let outcome: String?
  }

  enum Kind: String, Codable { case question, approval, phone }
  let kind: Kind
  let title: String
  let detail: String?
  let options: [Option]
  var approvalEffectId: String?
}
