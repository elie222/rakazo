// Messages: the person's own texts in the Mac's Messages app.
//
//   access   opens the Messages database once; denied without Full Disk Access
//   recent   {chat?, people?, limit}: the newest messages, in one chat or across all of them
//   chat     {chat}: that chat's name and the people in it
//   send     {chat, text, recipient}: send to one approved participant by ID
//
// Reading opens the database read-only and binds every value. Sending passes the chat and text to
// a fixed AppleScript handler as arguments, never as script source.

import Carbon
import Foundation
import SQLite3

enum MessagesApp {
  static let commands: [String: Command] = [
    "access": { _ in
      _ = try Database()
      return true
    },
    "recent": { input in
      let limit = min(max(optionalField(input, "limit", as: Int.self) ?? 20, 1), 50)
      let id = optionalField(input, "chat", as: String.self)
      let approved = try id.map { _ in try field(input, "people", as: [String].self) }
      return try Database().recent(chat: id, approved: approved, limit: limit)
    },
    "chat": { input in
      guard let chat = try Database().chat(try field(input, "chat")) else {
        throw HelperError.target
      }
      return chat
    },
    "send": { input in
      try send(
        chat: try field(input, "chat"), text: try field(input, "text"),
        recipient: try field(input, "recipient"))
      return true
    },
  ]

  /// In UTF-16 code units, as the server counts them.
  static let maxText = 4_000

  final class Database {
    private var handle: OpaquePointer?

    init() throws {
      let path = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Messages/chat.db").path
      // macOS hides this file from apps without Full Disk Access.
      guard sqlite3_open_v2(path, &handle, SQLITE_OPEN_READONLY, nil) == SQLITE_OK,
        sqlite3_exec(handle, "SELECT 1 FROM message LIMIT 1", nil, nil, nil) == SQLITE_OK
      else {
        sqlite3_close(handle)
        handle = nil
        throw HelperError.denied
      }
    }

    deinit { sqlite3_close(handle) }

    func recent(chat: String?, approved: [String]?, limit: Int) throws -> [[String: Any]] {
      // This read-only connection closes after one command. Keep the roster and texts in one snapshot.
      if let chat {
        guard sqlite3_exec(handle, "BEGIN", nil, nil, nil) == SQLITE_OK,
          let people = try self.chat(chat)?["people"] as? [String], people == approved
        else { throw HelperError.target }
      }
      return try query(
        """
        SELECT m.guid, m.text, m.attributedBody, m.is_from_me, m.date, m.service, h.id,
               c.guid, c.display_name, c.chat_identifier
        FROM message m
        JOIN chat_message_join j ON j.message_id = m.ROWID
        JOIN chat c ON c.ROWID = j.chat_id
        LEFT JOIN handle h ON h.ROWID = m.handle_id
        WHERE (?1 IS NULL OR c.guid = ?1) AND m.item_type = 0 AND m.associated_message_type = 0
          AND (?1 IS NULL OR m.is_from_me = 1 OR EXISTS (
            SELECT 1 FROM chat_handle_join member
            WHERE member.chat_id = c.ROWID AND member.handle_id = m.handle_id
          ))
        ORDER BY m.date DESC
        LIMIT 500
        """, [chat], limit: limit
      ) { row in
        guard let id = row[0] as? String, let chatId = row[7] as? String else { return nil }
        func readable(_ value: String?) -> String? {
          guard let value,
            !value.trimmingCharacters(
              in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{fffc}"))
            ).isEmpty
          else { return nil }
          return value
        }
        guard
          let text = readable(row[1] as? String)
            ?? readable((row[2] as? Data).flatMap(attributedText))
        else { return nil }
        let fromMe = (row[3] as? Int64 ?? 0) != 0
        var message: [String: Any] = [
          "id": id,
          "chat": ["id": chatId, "name": chatName(row[8], row[9])],
          "from": fromMe ? "me" : ((row[6] as? String) ?? ""),
          "text": clipped(text, maxText: maxText),
          "truncated": text.utf16.count > maxText,
          "service": (row[5] as? String) ?? "",
        ]
        if let sent = appleDate(row[4] as? Int64) { message["sentAt"] = sent }
        return message
      }
    }

    func chat(_ id: String) throws -> [String: Any]? {
      guard
        let row = try query(
          "SELECT ROWID, display_name, chat_identifier FROM chat WHERE guid = ?1", [id]
        ).first,
        let rowId = row[0] as? Int64
      else { return nil }
      let people = try query(
        """
        SELECT h.id FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id
        WHERE j.chat_id = ?1 ORDER BY h.id
        """, [rowId]
      ).compactMap { $0[0] as? String }
      return ["id": id, "name": chatName(row[1], row[2]), "people": people]
    }

    private func query(_ sql: String, _ values: [Any?]) throws -> [[Any?]] {
      try query(sql, values, limit: .max) { $0 }
    }

    private func query<T>(_ sql: String, _ values: [Any?], limit: Int, decode: ([Any?]) -> T?)
      throws -> [T]
    {
      var statement: OpaquePointer?
      guard sqlite3_prepare_v2(handle, sql, -1, &statement, nil) == SQLITE_OK else {
        throw HelperError(code: "failed")
      }
      defer { sqlite3_finalize(statement) }
      let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
      for (index, value) in values.enumerated() {
        let position = Int32(index + 1)
        switch value {
        case let text as String: sqlite3_bind_text(statement, position, text, -1, transient)
        case let number as Int: sqlite3_bind_int64(statement, position, Int64(number))
        case let number as Int64: sqlite3_bind_int64(statement, position, number)
        default: sqlite3_bind_null(statement, position)
        }
      }
      var rows: [T] = []
      while rows.count < limit {
        let step = sqlite3_step(statement)
        if step == SQLITE_DONE { break }
        guard step == SQLITE_ROW else { throw HelperError(code: "failed") }
        let row = (0..<sqlite3_column_count(statement)).map { column -> Any? in
          switch sqlite3_column_type(statement, column) {
          case SQLITE_INTEGER: return sqlite3_column_int64(statement, column)
          case SQLITE_TEXT: return String(cString: sqlite3_column_text(statement, column))
          case SQLITE_BLOB:
            guard let bytes = sqlite3_column_blob(statement, column) else { return nil }
            return Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, column)))
          default: return nil
          }
        }
        if let decoded = decode(row) { rows.append(decoded) }
      }
      return rows
    }
  }

  static func chatName(_ name: Any?, _ identifier: Any?) -> String {
    if let name = name as? String, !name.isEmpty { return name }
    return (identifier as? String) ?? ""
  }

  /// Newer macOS keeps the text only in this archived attributed string. Its typedstream holds the
  /// plain text as the first NSString, which is read directly so no archived object is decoded.
  static func attributedText(_ data: Data) -> String? {
    let bytes = [UInt8](data)
    let marker = [UInt8]("NSString".utf8)
    guard bytes.count > marker.count,
      let found = (0...(bytes.count - marker.count)).first(where: {
        bytes[$0..<($0 + marker.count)].elementsEqual(marker)
      })
    else { return nil }
    // A few class-version bytes, then "+" starts the string's length and UTF-8 bytes.
    let after = found + marker.count
    guard let plus = bytes[after..<min(after + 8, bytes.count)].firstIndex(of: 0x2B) else {
      return nil
    }
    var index = plus + 1
    func integer(_ size: Int) -> Int? {
      guard index + size <= bytes.count else { return nil }
      defer { index += size }
      return (0..<size).reduce(0) { $0 | Int(bytes[index + $1]) << (8 * $1) }
    }
    guard let tag = integer(1) else { return nil }
    let length: Int?
    switch tag {
    case 0x81: length = integer(2)
    case 0x82: length = integer(4)
    default: length = tag < 0x80 ? tag : nil
    }
    guard let length, index + length <= bytes.count else { return nil }
    return String(bytes: bytes[index..<(index + length)], encoding: .utf8)
  }

  /// Messages counts from 2001 in nanoseconds; older databases used seconds.
  static func appleDate(_ value: Int64?) -> String? {
    guard let value, value > 0 else { return nil }
    let seconds = value > 1_000_000_000_000 ? Double(value) / 1_000_000_000 : Double(value)
    return ISO8601DateFormatter().string(from: Date(timeIntervalSinceReferenceDate: seconds))
  }

  static let sendScript = """
    on send_text(chatId, messageText, approvedHandle)
      tell application "Messages"
        set members to participants of chat id chatId
        if (count of members) is not 1 then error number -1728
        set targetId to id of item 1 of members
        considering case
          if handle of participant id targetId is not approvedHandle then error number -1728
        end considering
        send messageText to participant id targetId
      end tell
    end send_text
    """

  /// Address the participant directly, never a chat whose membership can change during delivery.
  static func send(chat: String, text: String, recipient: String) throws {
    guard !recipient.isEmpty, !text.isEmpty, text.utf16.count <= maxText,
      try Database().chat(chat)?["people"] as? [String] == [recipient]
    else { throw HelperError.target }
    guard let script = NSAppleScript(source: sendScript) else { throw HelperError(code: "failed") }
    let arguments = NSAppleEventDescriptor.list()
    arguments.insert(NSAppleEventDescriptor(string: chat), at: 1)
    arguments.insert(NSAppleEventDescriptor(string: text), at: 2)
    arguments.insert(NSAppleEventDescriptor(string: recipient), at: 3)
    let event = NSAppleEventDescriptor(
      eventClass: AEEventClass(kASAppleScriptSuite),
      eventID: AEEventID(kASSubroutineEvent),
      targetDescriptor: NSAppleEventDescriptor.currentProcess(),
      returnID: AEReturnID(kAutoGenerateReturnID),
      transactionID: AETransactionID(kAnyTransactionID))
    event.setParam(
      NSAppleEventDescriptor(string: "send_text"), forKeyword: AEKeyword(keyASSubroutineName))
    event.setParam(arguments, forKeyword: keyDirectObject)
    var error: NSDictionary?
    script.executeAppleEvent(event, error: &error)
    guard let error else { return }
    // -1743: the person refused Rakazo control of Messages in Privacy & Security, Automation.
    if (error[NSAppleScript.errorNumber] as? Int) == -1743 { throw HelperError.denied }
    throw HelperError(code: "failed")
  }
}
