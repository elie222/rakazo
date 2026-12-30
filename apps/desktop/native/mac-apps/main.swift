// The Mac's own apps for desktop bots. The main process runs one command per process:
//
//   rakazo-mac-apps <app> <command>
//
// The command's JSON object arrives on stdin, and one JSON line answers on stdout:
//   {"ok": <result>}
//   {"error": "<code>"}   denied, target, date, identifier, unsupported or failed
// Each app keeps its commands in its own file and is listed in `apps` below.

import Foundation

struct HelperError: Error {
  let code: String

  /// macOS refused access, or the person turned it off in System Settings.
  static let denied = HelperError(code: "denied")
  /// The calendar, list or other container named in the input is not there or not writable.
  static let target = HelperError(code: "target")
  static let date = HelperError(code: "date")
  static let identifier = HelperError(code: "identifier")
}

typealias Input = [String: Any]
typealias Command = (Input) throws -> Any

let apps: [String: [String: Command]] = [
  "calendar": CalendarApp.commands,
  "reminders": RemindersApp.commands,
  "messages": MessagesApp.commands,
  "contacts": ContactsApp.commands,
  "location": LocationApp.commands,
]

func answer(_ object: [String: Any]) -> Never {
  let data =
    (try? JSONSerialization.data(withJSONObject: object)) ?? Data(#"{"error":"failed"}"#.utf8)
  FileHandle.standardOutput.write(data + Data("\n".utf8))
  exit(0)
}

func field<Value>(_ input: Input, _ key: String, as _: Value.Type = Value.self) throws -> Value {
  guard let value = input[key] as? Value else { throw HelperError(code: "failed") }
  return value
}

func optionalField<Value>(_ input: Input, _ key: String, as _: Value.Type = Value.self) -> Value? {
  input[key] as? Value
}

let arguments = CommandLine.arguments
guard arguments.count == 3, let command = apps[arguments[1]]?[arguments[2]] else {
  answer(["error": "unsupported"])
}
let stdin = FileHandle.standardInput.readDataToEndOfFile()
guard
  let input = stdin.isEmpty
    ? Input() : (try? JSONSerialization.jsonObject(with: stdin)) as? Input
else { answer(["error": "failed"]) }
do {
  answer(["ok": try command(input)])
} catch let error as HelperError {
  answer(["error": error.code])
} catch {
  answer(["error": "failed"])
}
