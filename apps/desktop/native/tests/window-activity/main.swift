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
