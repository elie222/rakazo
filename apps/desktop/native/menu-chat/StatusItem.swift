import AppKit

// Exact and Blood run the same panel without an Electron Tray.
@MainActor
final class ChatStatusItem: NSObject {
  struct Event: Encodable {
    enum Kind: String, Encodable { case anchor, toggle }
    let type: Kind
    let session: String
    let anchor: Anchor
  }

  private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
  private let session: String
  private let emit: (Event) -> Void
  private var lastAnchor: Anchor?

  init(session: String, emit: @escaping (Event) -> Void) {
    self.session = session
    self.emit = emit
    super.init()
    guard let button = item.button, let mark = MenuMark.mark else {
      NSApp.terminate(nil)
      return
    }
    mark.isTemplate = true
    button.image = mark
    button.toolTip = "Rakazo"
    button.setAccessibilityLabel("Rakazo")
    button.target = self
    button.action = #selector(toggle)
    if let window = button.window {
      for name in [NSWindow.didMoveNotification, NSWindow.didChangeScreenNotification] {
        NotificationCenter.default.addObserver(
          self, selector: #selector(moved), name: name, object: window)
      }
    }
    NotificationCenter.default.addObserver(
      self, selector: #selector(moved), name: NSApplication.didChangeScreenParametersNotification,
      object: nil)
    moved()
  }

  func cover(_ covered: Bool) {
    // Keep the same hit area when the panel draws the mark over the menu bar.
    item.button?.image = covered ? nil : MenuMark.mark
  }

  @objc private func moved() {
    // AppKit positions the window and the button in separate notifications.
    DispatchQueue.main.async { [weak self] in self?.send(.anchor) }
  }

  @objc private func toggle() { send(.toggle) }

  private func send(_ type: Event.Kind) {
    guard let button = item.button, let window = button.window,
      let primary = NSScreen.screens.first else { return }
    let frame = window.convertToScreen(button.convert(button.bounds, to: nil))
    // AppKit temporarily puts a new item at the bottom of the screen before
    // the menu bar server assigns its slot. Never anchor a preview there.
    guard !frame.isEmpty, NSScreen.screens.contains(where: { screen in
      let height = max(NSStatusBar.system.thickness, screen.frame.maxY - screen.visibleFrame.maxY)
      return screen.frame.contains(CGPoint(x: frame.midX, y: frame.midY))
        && screen.frame.maxY - frame.minY <= height + 1
    }) else { return }
    let anchor = Anchor(
      x: frame.minX, y: primary.frame.maxY - frame.maxY, width: frame.width, height: frame.height)
    if type == .anchor && anchor == lastAnchor { return }
    lastAnchor = anchor
    emit(Event(type: type, session: session, anchor: anchor))
  }
}
