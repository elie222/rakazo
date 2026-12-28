import AppKit
import Security

private func executable(_ pid: pid_t) -> URL? {
  var path = [CChar](repeating: 0, count: 4096)
  guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { return nil }
  return URL(fileURLWithPath: String(cString: path))
}

private func parent(_ pid: pid_t) -> pid_t? {
  var info = proc_bsdinfo()
  let size = Int32(MemoryLayout.size(ofValue: info))
  guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
  return pid_t(info.pbi_ppid)
}

private func sameSigner(_ app: SecStaticCode) -> Bool {
  var dialog: SecCode?
  var ownCode: SecStaticCode?
  var ownInfo: CFDictionary?
  var appInfo: CFDictionary?
  let flags = SecCSFlags(rawValue: kSecCSSigningInformation)
  guard SecCodeCopySelf([], &dialog) == errSecSuccess, let dialog,
    SecCodeCopyStaticCode(dialog, [], &ownCode) == errSecSuccess, let ownCode,
    SecCodeCopySigningInformation(ownCode, flags, &ownInfo) == errSecSuccess,
    SecCodeCopySigningInformation(app, flags, &appInfo) == errSecSuccess,
    let own = ownInfo as? [String: Any], let host = appInfo as? [String: Any],
    host[kSecCodeInfoIdentifier as String] as? String == "dev.rakazo.bloodbot"
  else { return false }
  // Local builds are ad hoc. A distributed helper must have the app's team.
  let key = kSecCodeInfoTeamIdentifier as String
  return (own[key] as? String) == (host[key] as? String)
}

private func validProcess(_ pid: pid_t, at url: URL) -> Bool {
  let attributes = [kSecGuestAttributePid as String: pid] as CFDictionary
  var code: SecCode?
  guard executable(pid) == url,
    SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess,
    let code, SecCodeCheckValidity(code, [], nil) == errSecSuccess else { return false }
  return true
}

// Blood starts the bundled Node bridge, which alone launches this dialog.
// Checking Node alone would also admit arbitrary scripts run with that binary.
private func trustedCaller() -> Bool {
  let bridge = getppid()
  guard let helper = executable(getpid()), let app = parent(bridge) else { return false }
  let folder = helper.deletingLastPathComponent()
  let bundle = folder.deletingLastPathComponent().deletingLastPathComponent()
  var code: SecStaticCode?
  let flags = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckNestedCode)
  guard bundle.pathExtension == "app",
    validProcess(bridge, at: folder.appendingPathComponent("rakazo-node")),
    validProcess(app, at: folder.appendingPathComponent("BloodBot")),
    SecStaticCodeCreateWithPath(bundle as CFURL, [], &code) == errSecSuccess,
    let code, SecStaticCodeCheckValidity(code, flags, nil) == errSecSuccess, sameSigner(code)
  else { return false }
  return getppid() == bridge && parent(bridge) == app
}

private let limit = 64 * 1024

private func privatePipe(_ fd: Int32) -> Bool {
  var info = stat()
  guard fstat(fd, &info) == 0 else { return false }
  if info.st_mode & S_IFMT == S_IFIFO { return true }
  var address = sockaddr()
  var length = socklen_t(MemoryLayout.size(ofValue: address))
  return getpeername(fd, &address, &length) == 0 && address.sa_family == AF_UNIX
}

private struct Request: Decodable {
  struct Field: Decodable {
    enum Kind: String, Decodable { case text, secret, lines, toggle }
    let key, label, value: String
    let kind: Kind
    let required: Bool
  }
  let title, destination, submit: String
  let fields: [Field]

  static func read() -> Self? {
    var data = Data()
    while data.count <= limit {
      let byte = getchar()
      if byte == EOF { break }
      if byte == 10 {
        guard let request = try? JSONDecoder().decode(Self.self, from: data),
          (1...9).contains(request.fields.count), !request.title.isEmpty, !request.submit.isEmpty,
          request.fields.allSatisfy({ !$0.label.isEmpty })
        else { return nil }
        return request
      }
      data.append(UInt8(byte))
    }
    return nil
  }
}

private struct Reply: Encodable {
  let type: String
  var values: [String]?

  func encoded() -> Data? {
    guard var data = try? JSONEncoder().encode(self), data.count < limit else { return nil }
    data.append(10)
    return data
  }
}

private final class Column: NSView {
  override var isFlipped: Bool { true }

  func append(_ view: NSView, height: CGFloat, gap: CGFloat) {
    view.frame = NSRect(x: 0, y: frame.height + gap, width: frame.width, height: height)
    addSubview(view)
    frame.size.height = view.frame.maxY
  }

  func label(_ text: String, font: NSFont, gap: CGFloat) {
    let plain = text.unicodeScalars.filter { !$0.properties.isBidiControl }
    let label = NSTextField(wrappingLabelWithString: String(plain))
    label.font = font
    label.lineBreakMode = .byCharWrapping
    let size = label.cell!.cellSize(forBounds: NSRect(x: 0, y: 0, width: frame.width, height: 10000))
    append(label, height: ceil(size.height), gap: gap)
  }
}

private final class InputWindow: NSWindow {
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

private final class Form: NSObject, NSWindowDelegate, NSTextFieldDelegate {
  let request: Request
  let window = InputWindow(
    contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
  var inputs: [NSControl] = []
  let submit = NSButton()
  let width: CGFloat = 416

  init(_ request: Request) {
    self.request = request
    super.init()
    window.title = "Blood Bot"
    window.delegate = self
    window.isRestorable = false
    window.isReleasedWhenClosed = false
    let page = Column(frame: NSRect(x: 0, y: 0, width: width, height: 0))
    page.label(request.title, font: .systemFont(ofSize: 17, weight: .semibold), gap: 0)
    if !request.destination.isEmpty {
      page.label(request.destination, font: .systemFont(ofSize: 13), gap: 8)
    }
    let fields = Column(frame: NSRect(x: 0, y: 0, width: width, height: 0))
    for field in request.fields {
      let gap: CGFloat = inputs.isEmpty ? 4 : 14
      if field.kind == .toggle {
        let button = NSButton(checkboxWithTitle: field.label, target: self, action: #selector(update))
        button.state = field.value == "true" ? .on : .off
        fields.append(button, height: 22, gap: gap)
        inputs.append(button)
      } else {
        fields.label(field.label, font: .systemFont(ofSize: 12, weight: .medium), gap: gap)
        let input = field.kind == .text ? NSTextField() : NSSecureTextField()
        input.setAccessibilityLabel(field.label)
        input.delegate = self
        input.bezelStyle = .roundedBezel
        input.controlSize = .large
        input.font = .systemFont(ofSize: 14)
        input.usesSingleLineMode = field.kind != .lines
        input.stringValue = field.value
        fields.append(input, height: 32, gap: 5)
        inputs.append(input)
      }
    }
    // Only scroll the inputs. Shared browser and replacement warnings stay in view.
    let available = (NSScreen.main?.visibleFrame.height ?? 700) - page.frame.height - 192
    guard available >= 88 else { exit(1) }
    fields.frame.size.height += 5
    let scroll = NSScrollView()
    scroll.drawsBackground = false
    let height = min(available, fields.frame.height)
    page.append(scroll, height: height, gap: 16)
    if height < fields.frame.height {
      scroll.hasVerticalScroller = true
      scroll.scrollerStyle = .overlay
    }
    scroll.frame = scroll.frame.insetBy(dx: -5, dy: 0)
    scroll.automaticallyAdjustsContentInsets = false
    scroll.contentInsets = NSEdgeInsets(top: 0, left: 5, bottom: 0, right: 5)
    scroll.documentView = fields
    let actions = NSView()
    page.append(actions, height: 32, gap: 16)
    let dismiss = NSButton(title: "Dismiss request", target: self, action: #selector(decline))
    dismiss.hasDestructiveAction = true
    let cancel = NSButton(title: "Cancel", target: self, action: #selector(cancelRequest))
    cancel.keyEquivalent = "\u{1b}"
    submit.title = request.submit
    submit.target = self
    submit.action = #selector(send)
    submit.keyEquivalent = "\r"
    for button in [dismiss, cancel, submit] {
      button.bezelStyle = .rounded
      button.controlSize = .large
      button.sizeToFit()
      actions.addSubview(button)
    }
    submit.frame.origin.x = width - submit.frame.width
    cancel.frame.origin.x = submit.frame.minX - cancel.frame.width - 8
    guard cancel.frame.minX >= dismiss.frame.maxX + 8 else { exit(1) }
    window.setContentSize(NSSize(width: width + 48, height: page.frame.height + 40))
    page.frame.origin = NSPoint(x: 24, y: 20)
    window.contentView!.addSubview(page)
    window.initialFirstResponder = inputs.first
    window.center()
    update()
  }

  func controlTextDidChange(_ notification: Notification) { update() }

  private func response() -> Data? {
    var values: [String] = []
    var filled = false
    for (field, input) in zip(request.fields, inputs) {
      let toggle = input as? NSButton
      let value = toggle.map { $0.state == .on ? "true" : "false" } ?? input.stringValue
      let present = toggle.map { $0.state == .on } ?? !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      if field.required && !present { return nil }
      if present { filled = true }
      values.append(value)
    }
    return filled ? Reply(type: "submit", values: values).encoded() : nil
  }

  @objc func update() { submit.isEnabled = response() != nil }
  @objc func send() { if let data = response() { finish(data) } }
  @objc func decline() { finish(Reply(type: "dismiss").encoded()!) }
  @objc func cancelRequest() { finish(Reply(type: "cancel").encoded()!) }
  func windowWillClose(_ notification: Notification) { cancelRequest() }

  private func finish(_ data: Data) -> Never {
    window.orderOut(nil)
    do { try FileHandle.standardOutput.write(contentsOf: data) } catch { exit(1) }
    exit(0)
  }
}

guard CommandLine.arguments.count == 1, trustedCaller(), privatePipe(STDIN_FILENO), privatePipe(STDOUT_FILENO),
  let request = Request.read() else { exit(1) }
// The parent owns the dialog. A second request or EOF invalidates this one.
DispatchQueue.global().async {
  _ = getchar()
  _exit(1)
}
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
private let form = Form(request)
form.window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
app.run()
