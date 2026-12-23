// Input monitoring needs only window identity. Once interrupted, only a new
// observation can start another action.
struct WindowActivity {
  let pid: Int32
  let window: UInt32
  private(set) var interrupted = false

  mutating func keyboard(active: Bool, focusedTarget: Bool?) {
    if active && focusedTarget != false { interrupted = true }
  }

  mutating func pointer(owner: Int32?, number: UInt32?, floating: Bool) {
    if owner == nil || (owner == pid && (number == window || floating || number == nil)) {
      interrupted = true
    }
  }

  func canShowPointer(owner: Int32, number: UInt32, covered: Bool) -> Bool {
    !interrupted && owner == pid && number == window && !covered
  }
}

// Keep the requester on one line, inside the panel's own quotation and direction boundaries.
func controlBotLabel(_ name: String?) -> String {
  let safe = (name ?? "").unicodeScalars.filter { scalar in
    switch scalar.properties.generalCategory {
    case .control, .format, .lineSeparator, .paragraphSeparator, .initialPunctuation, .finalPunctuation:
      return false
    default: return scalar != "\""
    }
  }
  let label = String(safe).drop(while: { $0.isWhitespace }).prefix(32)
  return label.isEmpty ? "Unnamed bot" : String(label)
}
