import Foundation

/// A bot's push applied to the widgets' saved snapshot while the app is closed. The rules come
/// from the snapshot (`rules` in lib/widgets/widget-snapshot.ts), so the order and the states a
/// push sets have one definition, the app's.
enum WidgetSnapshotPatch {
  /// The patched snapshot, `json` itself when the push's bot is already marked as it would be, or
  /// nil when the push is not for a bot the snapshot draws. A push may change a bot's state and
  /// unread mark, never its message or the time it was written: the push's words may be someone
  /// else's, so the preview waits for the app. Only a push for the snapshot's account marks it, so
  /// one sent before an account switch never does.
  static func apply(push data: [AnyHashable: Any], to json: String) -> String? {
    guard data["groupId"] == nil, let kind = data["kind"] as? String,
      let botId = data["botId"] as? String, let userId = data["userId"] as? String,
      let raw = json.data(using: .utf8),
      var snapshot = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
      snapshot["userId"] as? String == userId,
      var bots = snapshot["bots"] as? [[String: Any]],
      let rules = snapshot["rules"] as? [String: Any],
      let order = rules["order"] as? [String],
      let states = rules["push"] as? [String: String],
      let index = bots.firstIndex(where: {
        $0["id"] as? String == botId
          && (data["spaceId"] == nil || $0["spaceId"] as? String == data["spaceId"] as? String)
      })
    else { return nil }
    var bot = bots[index]
    // The row opens one of the bot's chats; fail closed if the push names a chat this row does not match.
    if let pushed = data["threadId"] as? String, bot["threadId"] as? String != pushed {
      return nil
    }
    let was = bot["state"] as? String
    var state = (data["runId"] != nil ? states["\(kind):run"] : nil) ?? states[kind] ?? was
    if state == "waiting", bot["canWait"] as? Bool == false {
      state = was
    }
    // Still a push after any inbox read already running, which must not clear this mark.
    if state == was && bot["unread"] as? Bool == true { return json }
    bot["unread"] = true
    if let state, state != was {
      bot["state"] = state
      bot["activity"] = (snapshot["labels"] as? [String: String])?[state]
      let waiting = snapshot["waiting"] as? Int ?? 0
      snapshot["waiting"] = max(0, waiting + (state == "waiting" ? 1 : was == "waiting" ? -1 : 0))
    }
    // First among the bots in its state, as the most recent news.
    bots.remove(at: index)
    let rank = { (entry: [String: Any]) in
      order.firstIndex(of: entry["state"] as? String ?? "") ?? order.count
    }
    let mine = rank(bot)
    bots.insert(bot, at: bots.firstIndex { rank($0) >= mine } ?? bots.count)
    snapshot["bots"] = bots
    guard let patched = try? JSONSerialization.data(withJSONObject: snapshot) else { return nil }
    return String(data: patched, encoding: .utf8)
  }
}
