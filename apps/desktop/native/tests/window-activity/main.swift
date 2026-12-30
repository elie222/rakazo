// Compile with WindowActivity.swift only. This fixture has no AppKit dependency.
var camera = WindowActivity(pid: 42, window: 7)
for _ in 0..<3 {
  camera.keyboard(active: false, focusedTarget: nil)
  camera.pointer(owner: 11, number: 4, floating: false)
  precondition(camera.canShowPointer(owner: 42, number: 7, covered: false))
  precondition(!camera.canShowPointer(owner: 11, number: 4, covered: false))
  precondition(!camera.canShowPointer(owner: 42, number: 7, covered: true))
}
camera.keyboard(active: true, focusedTarget: false)
precondition(!camera.interrupted)
camera.keyboard(active: true, focusedTarget: true)
camera.keyboard(active: false, focusedTarget: nil)
precondition(camera.interrupted)
precondition(!camera.canShowPointer(owner: 42, number: 7, covered: false))

var fresh = WindowActivity(pid: 42, window: 7)
fresh.pointer(owner: 42, number: 8, floating: false)
precondition(!fresh.interrupted)
fresh.pointer(owner: 42, number: 7, floating: false)
precondition(fresh.interrupted)
var menu = WindowActivity(pid: 42, window: 7)
menu.pointer(owner: 42, number: 8, floating: true)
precondition(menu.interrupted)

precondition(controlBotLabel("“Pi\u{202e}p”\n\u{2069}") == "Pip")
precondition(controlBotLabel(" \u{2028}\u{200f}") == "Unnamed bot")
precondition(controlBotLabel("助手") == "助手")

final class FakeNode {
  let role: String
  let label: String?
  var children: [FakeNode]
  var failRole = false
  var failChildren = false

  init(_ role: String, label: String? = nil, children: [FakeNode] = []) {
    self.role = role
    self.label = label
    self.children = children
  }
}

func walk(_ root: FakeNode, maxNodes: Int = maxControlNodes) -> ControlSnapshot<String>? {
  collectControls(
    root: root,
    maxNodes: maxNodes,
    roleOf: { $0.failRole ? nil : $0.role },
    controlOf: { node, role in role == "AXButton" ? node.label : nil },
    childrenOf: { $0.failChildren ? nil : $0.children }
  )
}

// Breadth-first traversal reaches shallow toolbar controls before deep web content and stays bounded.
let deepWeb = (0..<25).reduce(FakeNode("AXButton", label: "Deep")) { child, _ in
  FakeNode("AXGroup", children: [child])
}
let browser = FakeNode("AXWindow", children: [
  FakeNode("AXWebArea", children: [deepWeb]),
  FakeNode("AXToolbar", children: [FakeNode("AXButton", label: "Reload")]),
])
let bounded = walk(browser, maxNodes: 8)
precondition(bounded != nil)
precondition(bounded!.truncated)
precondition(bounded!.items == ["Reload"])
// Truncated snapshots must fail closed on both direct press and sameControls comparison.
precondition(bounded!.unique(where: { $0 == "Reload" }) == nil)
precondition(!bounded!.matches(bounded!, by: ==))

// Complete snapshots match when equal, reject differences, resolve unique controls, and reject duplicates.
let duplicate = FakeNode("AXWindow", children: [
  FakeNode("AXButton", label: "Save"),
  FakeNode("AXButton", label: "Save"),
  FakeNode("AXButton", label: "Cancel"),
])
let complete = walk(duplicate, maxNodes: 10)
precondition(complete != nil && !complete!.truncated)
precondition(complete!.matches(complete!, by: ==))
precondition(!complete!.matches(bounded!, by: ==))
precondition(complete!.unique(where: { $0 == "Cancel" }) == "Cancel")
precondition(complete!.unique(where: { $0 == "Save" }) == nil)

// Exact boundary is not marked truncated; one more node marks truncated.
let three = FakeNode("AXWindow", children: [
  FakeNode("AXButton", label: "A"),
  FakeNode("AXButton", label: "B"),
])
let exact = walk(three, maxNodes: 3)
precondition(exact != nil && !exact!.truncated && exact!.items == ["A", "B"])
let over = walk(three, maxNodes: 2)
precondition(over != nil && over!.truncated && over!.items == ["A"])

// Trees larger than the old 2000-node guard complete without failing.
let largeChildren = (0..<2500).map { i in
  i == 2499 ? FakeNode("AXButton", label: "Submit") : FakeNode("AXStaticText")
}
var queriedStaticTextChildren = false
let large = FakeNode("AXWindow", children: largeChildren)
let largeResult = collectControls(
  root: large,
  roleOf: { $0.role },
  controlOf: { node, role in role == "AXButton" ? node.label : nil },
  childrenOf: { node in
    if node.role == "AXStaticText" { queriedStaticTextChildren = true }
    return node.children
  }
)
precondition(largeResult != nil && !largeResult!.truncated)
precondition(largeResult!.items == ["Submit"])
precondition(!queriedStaticTextChildren)

// Real AX errors still fail closed.
let broken = FakeNode("AXWindow", children: [FakeNode("AXGroup")])
broken.children[0].failChildren = true
precondition(walk(broken) == nil)
let brokenRole = FakeNode("AXWindow", children: [FakeNode("AXGroup")])
brokenRole.children[0].failRole = true
precondition(walk(brokenRole) == nil)
