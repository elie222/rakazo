import AppKit
import SwiftUI

private final class ChatPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { false }

  // The avatar crosses the boundary between the menu bar and the desktop.
  override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
    frameRect
  }

  // This helper has no main menu to route the usual text editing commands.
  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command {
      let action: Selector?
      switch event.charactersIgnoringModifiers {
      case "a": action = #selector(NSText.selectAll(_:))
      case "c": action = #selector(NSText.copy(_:))
      case "x": action = #selector(NSText.cut(_:))
      case "v": action = #selector(NSText.paste(_:))
      default: action = nil
      }
      if let action, firstResponder?.tryToPerform(action, with: self) == true { return true }
    }
    return super.performKeyEquivalent(with: event)
  }
}

@main @MainActor
final class MiniChat: NSObject, NSApplicationDelegate {
  static func main() {
    let app = NSApplication.shared
    let delegate = MiniChat()
    app.setActivationPolicy(.accessory)
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
  }

  private let panel = ChatPanel(
    contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
    backing: .buffered, defer: false)
  #if NATIVE_MENU_CHAT
  private var statusItem: ChatStatusItem?
  private var covered = false {
    didSet { statusItem?.cover(covered) }
  }
  #else
  private var covered = false
  #endif
  private let menuBar = MenuBarAppearance()
  private var chat: Conversation?
  private var anchor = NSRect.zero
  private var menuHeight: CGFloat = 0
  private var hideTask: Task<Void, Never>?
  private var paintLink: CADisplayLink?
  private var firstTick = false
  private var pendingRestore: String?
  private var wheelEnd: Task<Void, Never>?
  private var consumeMomentum = false
  private var monitors: [Any] = []

  func applicationDidFinishLaunching(_ notification: Notification) {
    panel.backgroundColor = .clear
    panel.isOpaque = false
    panel.hasShadow = false
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.animationBehavior = .none
    panel.level = .init(rawValue: NSWindow.Level.statusBar.rawValue + 1)
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    panel.acceptsMouseMovedEvents = true
    panel.isMovable = false
    NotificationCenter.default.addObserver(
      self, selector: #selector(screenChanged(_:)),
      name: NSApplication.didChangeScreenParametersNotification, object: nil)
    for name in [
      NSWorkspace.screensDidSleepNotification, NSWorkspace.sessionDidResignActiveNotification,
    ] {
      NSWorkspace.shared.notificationCenter.addObserver(
        self, selector: #selector(screenChanged(_:)), name: name, object: nil)
    }
    Self.emit(Action(type: .ready))
    DispatchQueue.global(qos: .userInitiated).async {
      let decoder = JSONDecoder()
      while let line = readLine() {
        // Later updates can reuse earlier rows. Never continue with a missing base.
        guard let update = try? decoder.decode(Update.self, from: Data(line.utf8)) else { break }
        DispatchQueue.main.sync { self.receive(update) }
      }
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
  }

  private static func emit(_ action: some Encodable) {
    guard var data = try? JSONEncoder().encode(action) else { return }
    data.append(0x0a)
    do { try FileHandle.standardOutput.write(contentsOf: data) } catch { NSApp.terminate(nil) }
  }

  private func receive(_ update: Update) {
    if chat == nil, case .roster(let bots, let labels) = update.event, !bots.isEmpty {
      let chat = Conversation(session: update.session, bots: bots, labels: labels, emit: Self.emit)
      chat.onStageChange = { [weak self] stage in self?.refresh(stage) }
      chat.onReturnToTray = { [weak self] in self?.restoreTray() }
      self.chat = chat
      #if NATIVE_MENU_CHAT
      statusItem = ChatStatusItem(session: update.session, emit: Self.emit)
      #endif
      // Building the panel takes several frames. Do it before the first click.
      place(under: Anchor(x: 0, y: 0, width: 0, height: 0), chat: chat)
      return
    }
    guard let chat, chat.session == update.session else { return }
    switch update.event {
    case .roster(let bots, let labels):
      chat.roster(bots, labels: labels)
    case .toggle(let bounds):
      if chat.stage != .chat { place(under: bounds, chat: chat) }
      chat.toggle()
    case .restored(let nonce):
      guard pendingRestore == nonce, chat.stage == .hidden else { return }
      pendingRestore = nil
      waitForPaint()
    case .alert(let bounds, let key, let text, let sound):
      guard chat.bots.contains(where: { $0.key == key }) else { return }
      if chat.stage == .hidden { place(under: bounds, chat: chat) }
      if sound { NSSound(named: "Glass")?.play() }
      chat.notify(botId: key.bot, threadId: key.thread, text: text)
    case .preview(let snapshot):
      chat.preload(snapshot)
    case .thread(let snapshot):
      chat.receive(snapshot)
    case .image(let key, let data):
      chat.receiveImage(key, data: data)
    case .sent(let id, let nonce, let seq):
      chat.sent(botId: id, nonce: nonce, seq: seq)
    case .link(let url, let prompt):
      guard chat.stage.visible else { return }
      guard let prompt else { return visit(url) }
      // A menu runs its own event loop. Opened from here, it would hold up later updates.
      RunLoop.main.perform { MainActor.assumeIsolated { self.ask(prompt, about: url) } }
    case .error(let id, let nonce, let message, let older):
      chat.failed(botId: id, nonce: nonce, message: message, older: older)
    }
  }

  private func ask(_ prompt: LinkPrompt, about url: URL) {
    let menu = NSMenu()
    menu.addItem(.sectionHeader(title: prompt.title))
    let open = menu.addItem(
      withTitle: prompt.open, action: #selector(openLink(_:)), keyEquivalent: "")
    open.subtitle = Self.address(of: url)
    if let always = prompt.always {
      menu.addItem(withTitle: always, action: #selector(trustLink(_:)), keyEquivalent: "")
    }
    for item in menu.items {
      item.target = self
      item.representedObject = url
    }
    menu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
  }

  /// Shows where a link leads: the whole host, without a sign-in name that could pass for one.
  private static func address(of url: URL) -> String {
    var parts = URLComponents(url: url, resolvingAgainstBaseURL: true)
    parts?.user = nil
    parts?.password = nil
    let text = parts?.string ?? url.absoluteString
    let limit = max(56, (url.host()?.count ?? 0) + 12)
    return text.count > limit ? text.prefix(limit) + "…" : text
  }

  @objc private func openLink(_ item: NSMenuItem) {
    if let url = item.representedObject as? URL { visit(url) }
  }

  @objc private func trustLink(_ item: NSMenuItem) {
    guard let url = item.representedObject as? URL else { return }
    chat?.trust(url)
    visit(url)
  }

  private func visit(_ url: URL) {
    NSWorkspace.shared.open(url)
    chat?.dismiss()
  }

  @objc private func screenChanged(_ notification: Notification) { chat?.dismiss() }

  private func place(under bounds: Anchor, chat: Conversation) {
    guard let primary = NSScreen.screens.first else { return }
    anchor = bounds.frame(primaryTop: primary.frame.maxY)
    let screen =
      NSScreen.screens.first(where: { $0.frame.intersects(anchor) }) ?? NSScreen.main ?? primary
    let frame = screen.frame
    let slot = min(bounds.iconSlotWidth ?? anchor.width, anchor.width)
    let x = anchor.isEmpty ? frame.midX : anchor.minX + slot / 2
    let margin = MenuFlight.chatWidth / 2 + 9
    let center = min(frame.maxX - margin, max(frame.minX + margin, x))
    menuHeight = max(NSStatusBar.system.thickness, frame.maxY - screen.visibleFrame.maxY)
    chat.availableHeight = max(320, screen.visibleFrame.height - 54)
    let height = chat.panelHeight + menuHeight + 54
    let target = NSRect(
      x: center - MenuFlight.panelWidth / 2, y: frame.maxY - height,
      width: MenuFlight.panelWidth, height: height)
    if panel.frame != target { panel.setFrame(target, display: true) }
    let view = MiniView(
      chat: chat, menuBar: menuBar, menuHeight: menuHeight, iconOffset: x - center,
      iconCenterY: frame.maxY - anchor.midY)
    if let host = panel.contentView as? NSHostingView<MiniView> {
      if host.rootView.menuHeight != menuHeight || host.rootView.iconOffset != view.iconOffset
        || host.rootView.iconCenterY != view.iconCenterY
      {
        host.rootView = view
      }
    } else {
      let host = NSHostingView(rootView: view)
      host.sizingOptions = []
      host.safeAreaRegions = []
      panel.contentView = host
    }
    // Settle the new geometry now, or the opening animation would also move the
    // panel over from its previous layout.
    panel.contentView?.layoutSubtreeIfNeeded()
  }

  // Ordering a window or setting an Electron tray image does not mean it has
  // reached the display. Keep the previous mark for a complete refresh interval.
  private func waitForPaint() {
    guard paintLink == nil else { return }
    firstTick = true
    let link = panel.displayLink(target: self, selector: #selector(painted(_:)))
    paintLink = link
    link.add(to: .main, forMode: .common)
  }

  @objc private func painted(_ link: CADisplayLink) {
    guard link === paintLink else { return }
    // The panel draws its mark only once it knows the menu bar's color.
    if chat?.stage != .hidden && menuBar.scheme == nil { return }
    if firstTick {
      firstTick = false
      return
    }
    link.invalidate()
    paintLink = nil
    if chat?.stage == .hidden {
      hidePanel()
    } else {
      covered = true
      Self.emit(Action(type: .tray, session: chat?.session, covered: true))
    }
  }

  private func restoreTray() {
    guard chat?.stage == .hidden, hideTask != nil else { return }
    hideTask?.cancel()
    hideTask = nil
    if covered {
      let nonce = UUID().uuidString
      pendingRestore = nonce
      covered = false
      Self.emit(Action(type: .tray, session: chat?.session, nonce: nonce, covered: false))
    } else {
      hidePanel()
    }
  }

  private func hidePanel() {
    panel.orderOut(nil)
    menuBar.stop()
  }

  private func refresh(_ stage: Stage) {
    hideTask?.cancel()
    hideTask = nil
    pendingRestore = nil
    // A reopen during the restoration handshake needs a new paint interval.
    paintLink?.invalidate()
    paintLink = nil
    if stage == .hidden {
      panel.ignoresMouseEvents = true
      wheelEnd?.cancel()
      for monitor in monitors { NSEvent.removeMonitor(monitor) }
      monitors.removeAll()
      panel.resignKey()
      // Normally the rendered mark triggers restoration. A sleeping display
      // or an interrupted animation may not deliver a final SwiftUI frame.
      hideTask = Task {
        try? await Task.sleep(for: .seconds(MenuFlight.closeTime + 0.03))
        if !Task.isCancelled { restoreTray() }
      }
      if chat?.reduceMotion == true { restoreTray() }
      return
    }
    menuBar.start()
    if !panel.isVisible {
      panel.orderFrontRegardless()
      panel.displayIfNeeded()
    }
    if !covered { waitForPaint() }
    if monitors.isEmpty {
      let mouse: NSEvent.EventTypeMask = [
        .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown,
      ]
      let global = NSEvent.addGlobalMonitorForEvents(matching: mouse) { [weak self] event in
        _ = self?.handle(event)
      }
      let local = NSEvent.addLocalMonitorForEvents(matching: [mouse, .keyDown, .scrollWheel]) {
        [weak self] event in
        self?.handle(event) == true ? nil : event
      }
      monitors = [global, local].compactMap { $0 }
    }
    updatePointer()
  }

  private var bubble: NSRect {
    guard let chat, chat.stage.visible else { return .zero }
    let size = chat.flight
    return NSRect(
      x: panel.frame.midX - size.width / 2,
      y: panel.frame.maxY - menuHeight - MenuFlight.menuGap - size.height,
      width: size.width, height: size.height)
  }

  private func updatePointer(moved: Bool = false) {
    guard let chat, chat.stage != .hidden else { return }
    let inside = bubble.contains(NSEvent.mouseLocation)
    panel.ignoresMouseEvents = !inside && !chat.swipe.tracking
    if inside && moved { chat.hoverPreview() }
  }

  private func handle(_ event: NSEvent) -> Bool {
    switch event.type {
    case .mouseMoved: updatePointer(moved: true)
    case .keyDown:
      if panel.isKeyWindow, event.keyCode == 53,
        (panel.firstResponder as? NSTextView)?.hasMarkedText() != true
      {
        chat?.dismiss()
        return true
      }
    case .scrollWheel:
      if let chat, event.window === panel { return scroll(event, chat: chat) }
    default:
      if event.window === panel && bubble.contains(NSEvent.mouseLocation) {
        panel.makeKey()
        chat?.engageTranscript(
          focus: NSEvent.mouseLocation.y < bubble.minY + MenuFlight.composerInset)
      } else if !anchor.contains(NSEvent.mouseLocation) {
        chat?.dismiss()
      }
    }
    return false
  }

  private func scroll(_ event: NSEvent, chat: Conversation) -> Bool {
    if !event.momentumPhase.isEmpty { return consumeMomentum }
    let swipe = chat.swipe
    wheelEnd?.cancel()
    if event.phase.contains(.began) { _ = swipe.finish(chat, cancelled: true) }
    if event.phase.contains(.cancelled) || event.phase.contains(.ended) {
      consumeMomentum = swipe.finish(chat, cancelled: event.phase.contains(.cancelled))
      updatePointer()
      return consumeMomentum
    }
    let point = panel.convertPoint(toScreen: event.locationInWindow)
    let bounds = bubble
    guard swipe.tracking || bounds.contains(point) else { return false }
    let y = bounds.maxY - point.y
    // Controls follow the finger. History keeps NSScrollView's configured direction.
    let region: PanelSwipe.Region
    if chat.showsTranscript {
      if y < MenuFlight.chatHeader {
        region = .header
      } else if y < bounds.height - MenuFlight.chatFooter
        && abs(point.x - bounds.midX) < MenuFlight.transcriptWidth / 2
      {
        region = .history
      } else {
        region = .background
      }
    } else if y >= MenuFlight.previewHeader && y < bounds.height - MenuFlight.composerInset {
      region = .preview
    } else {
      region = .background
    }
    let scale: CGFloat =
      event.hasPreciseScrollingDeltas ? (event.isDirectionInvertedFromDevice ? 1 : -1) : 20
    let delta = CGSize(
      width: event.scrollingDeltaX * scale,
      height: event.scrollingDeltaY
        * (region == .history || region == .preview ? abs(scale) : scale))
    consumeMomentum = swipe.move(delta, over: region, chat: chat)
    if event.phase.isEmpty {
      wheelEnd = Task {
        try? await Task.sleep(for: .milliseconds(130))
        guard !Task.isCancelled else { return }
        _ = swipe.finish(chat)
        updatePointer()
      }
    }
    return consumeMomentum
  }
}
