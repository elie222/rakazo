import Foundation

func prompt(_ fields: [String: Any]) throws -> WatchPrompt {
  let data = try JSONSerialization.data(withJSONObject: fields)
  return try JSONDecoder().decode(WatchThread.Message.Block.self, from: data).watchPrompt()
}

var approval: [String: Any] = [
  "kind": "ask", "status": "pending", "approvalEffectId": "effect",
  "text": "Read today's app usage?", "detail": "Home (Twin)", "detailFormat": "text",
  "actions": [["id": "allow", "label": "Allow once"], ["id": "deny", "label": "Deny"]],
]
let ordinary = try prompt(approval)
precondition(ordinary.kind == .approval && ordinary.options.map(\.id) == ["allow", "deny"])

approval["phoneReview"] = String(repeating: "a", count: 64)
let review = try prompt(approval)
precondition(review == WatchPrompt(kind: .phone, title: "", detail: nil, options: []))
