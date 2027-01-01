import AppKit

private class PassivePanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }

  init(size: NSSize) {
    super.init(contentRect: NSRect(origin: .zero, size: size),
      styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    level = .floating
    collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    hidesOnDeactivate = false
    isReleasedWhenClosed = false
    isOpaque = false
    backgroundColor = .clear
  }
}

private class Decision: NSObject {
  var answer: Bool?
  @objc func choose(_ sender: NSButton) { answer = sender.tag == 1 }
}

func allowForeground(bot: String, target: String, valid: () -> Bool) -> String {
  guard valid(), let screen = NSScreen.main else { return "denied" }
  let decision = Decision()
  let panel = PassivePanel(size: NSSize(width: 360, height: 136))
  let box = NSVisualEffectView(frame: panel.contentView!.bounds)
  box.material = .popover
  box.state = .active
  box.wantsLayer = true
  box.layer?.cornerRadius = 14
  panel.contentView = box
  let title = NSTextField(wrappingLabelWithString: "Rakazo needs foreground control for a moment")
  title.font = .boldSystemFont(ofSize: 13)
  title.frame = NSRect(x: 16, y: 92, width: 328, height: 34)
  box.addSubview(title)
  let requester = NSTextField(labelWithString: "Bot: “\u{2068}\(bot)\u{2069}”")
  requester.frame = NSRect(x: 16, y: 72, width: 328, height: 20)
  box.addSubview(requester)
  let label = NSTextField(labelWithString: target)
  label.frame = NSRect(x: 16, y: 50, width: 328, height: 20)
  box.addSubview(label)
  for (index, name) in ["Later", "Allow"].enumerated() {
    let button = NSButton(title: name, target: decision, action: #selector(Decision.choose))
    button.tag = index
    button.frame = NSRect(x: 176 + index * 84, y: 10, width: 82, height: 32)
    box.addSubview(button)
  }
  panel.setFrameTopLeftPoint(NSPoint(x: screen.visibleFrame.maxX - 380, y: screen.visibleFrame.maxY - 20))
  panel.orderFrontRegardless()
  defer { panel.orderOut(nil) }
  let deadline = ProcessInfo.processInfo.systemUptime + 12
  while ProcessInfo.processInfo.systemUptime < deadline && valid() {
    if let answer = decision.answer { return answer ? "ok" : "denied" }
    if let event = NSApp.nextEvent(matching: .any, until: Date(timeIntervalSinceNow: 0.1),
      inMode: .default, dequeue: true) { NSApp.sendEvent(event) }
  }
  return valid() ? "unanswered" : "denied"
}

func showPress(bot: String, at point: CGPoint) {
  guard let height = NSScreen.screens.first?.frame.height else { return }
  let panel = PassivePanel(size: NSSize(width: 190, height: 72))
  panel.ignoresMouseEvents = true
  panel.hasShadow = false
  panel.setFrameOrigin(NSPoint(x: point.x - 20, y: height - point.y - 49))
  let view = panel.contentView!
  view.wantsLayer = true
  let orange = NSColor.systemOrange.cgColor
  let arrow = CAShapeLayer()
  arrow.path = CGPath.polygon([CGPoint(x:20,y:49), CGPoint(x:26,y:24),
    CGPoint(x:32,y:33), CGPoint(x:43,y:34)])
  arrow.fillColor = orange
  arrow.strokeColor = NSColor.white.withAlphaComponent(0.85).cgColor
  arrow.lineWidth = 1.3
  view.layer?.addSublayer(arrow)
  let tag = NSTextField(labelWithString: bot)
  tag.font = .boldSystemFont(ofSize: 12)
  tag.textColor = .black
  tag.drawsBackground = true
  tag.backgroundColor = .systemOrange
  tag.sizeToFit()
  tag.frame = NSRect(x: 39, y: 8, width: min(146, tag.frame.width + 8), height: 18)
  view.addSubview(tag)
  let ring = CAShapeLayer()
  ring.frame = CGRect(x: 3, y: 32, width: 34, height: 34)
  ring.path = CGPath(ellipseIn: ring.bounds, transform: nil)
  ring.fillColor = nil
  ring.strokeColor = orange
  ring.lineWidth = 2
  view.layer?.addSublayer(ring)
  let ripple = CABasicAnimation(keyPath: "transform.scale")
  ripple.fromValue = 0.15
  ripple.toValue = 1
  ripple.duration = 0.32
  ring.add(ripple, forKey: nil)
  panel.orderFrontRegardless()
  NSAnimationContext.runAnimationGroup { context in
    context.duration = 0.55
    panel.animator().alphaValue = 0
  }
  RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.56))
  panel.orderOut(nil)
}

private extension CGPath {
  static func polygon(_ points: [CGPoint]) -> CGPath {
    let path = CGMutablePath()
    path.addLines(between: points)
    path.closeSubpath()
    return path
  }
}
