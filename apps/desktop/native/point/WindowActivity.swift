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

let maxControlNodes = 8000

struct ControlSnapshot<Item> {
  let items: [Item]
  let truncated: Bool

  // Both direct press and foreground commit require a complete control snapshot,
  // so truncated walks fail closed.
  func matches(_ other: ControlSnapshot<Item>, by areEquivalent: (Item, Item) -> Bool) -> Bool {
    guard !truncated, !other.truncated, items.count == other.items.count else { return false }
    return zip(items, other.items).allSatisfy(areEquivalent)
  }

  func unique(where matches: (Item) -> Bool) -> Item? {
    guard !truncated else { return nil }
    var found: Item?
    for item in items where matches(item) {
      if found != nil { return nil }
      found = item
    }
    return found
  }
}

// Walk controls breadth-first up to a bounded node cap so shallow window chrome
// is visited before deep web content and large trees stay bounded and deterministic.
func collectControls<Node, Item>(
  root: Node,
  maxNodes: Int = maxControlNodes,
  roleOf: (Node) -> String?,
  controlOf: (Node, String) -> Item?,
  childrenOf: (Node) -> [Node]?
) -> ControlSnapshot<Item>? {
  guard maxNodes > 0 else { return ControlSnapshot(items: [], truncated: true) }
  var queue = [root]
  var head = 0
  var items = [Item]()
  var truncated = false
  while head < queue.count {
    let node = queue[head]
    head += 1
    guard let role = roleOf(node) else { return nil }
    if let control = controlOf(node, role) {
      items.append(control)
    }
    if role == "AXStaticText" { continue }
    let remaining = maxNodes - queue.count
    if remaining <= 0 && truncated { continue }
    guard let children = childrenOf(node) else { return nil }
    if !children.isEmpty {
      if remaining <= 0 {
        truncated = true
      } else if children.count > remaining {
        queue.append(contentsOf: children.prefix(remaining))
        truncated = true
      } else {
        queue.append(contentsOf: children)
      }
    }
  }
  return ControlSnapshot(items: items, truncated: truncated)
}
