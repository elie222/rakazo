import AppKit
import ApplicationServices
import Foundation
import ScreenCaptureKit
import CoreImage
import Vision

setvbuf(stdout, nil, _IOLBF, 0)

let ownPid = getppid()
var previousApp: NSRunningApplication?
let maxChain = 8
let maxText = 4000
let maxGuard = 2000

func emit(_ reply: [String: Any]) {
  guard JSONSerialization.isValidJSONObject(reply),
    let data = try? JSONSerialization.data(withJSONObject: reply),
    let line = String(data: data, encoding: .utf8)
  else { return }
  print(line)
}

func screenLocked() -> Bool {
  guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return true }
  return (session["CGSSessionScreenIsLocked"] as? Bool) == true
    || (session["kCGSSessionOnConsoleKey"] as? Bool) == false
}

func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else {
    return nil
  }
  return value as? T
}

func frame(of element: AXUIElement) -> [String: Double]? {
  var position = CGPoint.zero
  var size = CGSize.zero
  guard let positionValue: AXValue = attribute(element, kAXPositionAttribute),
    let sizeValue: AXValue = attribute(element, kAXSizeAttribute),
    AXValueGetType(positionValue) == .cgPoint, AXValueGetType(sizeValue) == .cgSize,
    AXValueGetValue(positionValue, .cgPoint, &position),
    AXValueGetValue(sizeValue, .cgSize, &size)
  else { return nil }
  return [
    "x": Double(position.x), "y": Double(position.y),
    "width": Double(size.width), "height": Double(size.height),
  ]
}

func bounded(_ text: String?) -> String? {
  guard let text, !text.isEmpty else { return nil }
  return String(decoding: text.utf16.prefix(maxText), as: UTF16.self)
}

func isProtected(_ element: AXUIElement) -> Bool {
  guard let role: String = attribute(element, kAXRoleAttribute) else { return true }
  var value: CFTypeRef?
  let result = AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &value)
  if result != .success && result != .attributeUnsupported && result != .noValue { return true }
  return (value as? String) == (kAXSecureTextFieldSubrole as String) || role == "AXSecureTextField"
}

func elements(_ element: AXUIElement, _ name: String) -> [AXUIElement]? {
  var value: CFTypeRef?
  switch AXUIElementCopyAttributeValue(element, name as CFString, &value) {
  case .success: return value as? [AXUIElement] ?? []
  case .attributeUnsupported, .noValue, .notImplemented: return []
  default: return nil
  }
}

func guarded(_ pid: pid_t, _ rect: CGRect) -> Bool {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.25)
  guard var stack = elements(app, kAXWindowsAttribute) else { return true }
  var seen = 0
  while let element = stack.popLast() {
    seen += 1
    if seen > maxGuard { return true }
    if let box = frame(of: element),
      !CGRect(x: box["x"]!, y: box["y"]!, width: box["width"]!, height: box["height"]!).intersects(rect)
    {
      continue
    }
    guard !isProtected(element), let children = elements(element, kAXChildrenAttribute) else {
      return true
    }
    stack.append(contentsOf: children)
  }
  return false
}

func describe(_ element: AXUIElement) -> [String: Any] {
  let role: String = attribute(element, kAXRoleAttribute) ?? "AXUnknown"
  var item: [String: Any] = ["role": role]
  if let frame = frame(of: element) { item["frame"] = frame }
  if role == (kAXWindowRole as String) || role == "AXWebArea" { return item }
  if let title: String = attribute(element, kAXTitleAttribute), let text = bounded(title) {
    item["name"] = text
  } else if let label: String = attribute(element, kAXDescriptionAttribute),
    let text = bounded(label)
  {
    item["name"] = text
  }
  if let value: String = attribute(element, kAXValueAttribute), let text = bounded(value) {
    item["value"] = text
  }
  if let help: String = attribute(element, kAXHelpAttribute), let text = bounded(help) {
    item["description"] = text
  }
  return item
}

func overlayCovers(_ pid: pid_t, _ point: CGPoint) -> (covers: Bool, code: Int) {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.25)
  var found: AXUIElement?
  let result = AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &found)
  let code = Int(result.rawValue)
  if result == .noValue { return (false, code) }
  guard result == .success else { return (true, code) }
  guard let found else { return (false, code) }
  guard let box = frame(of: found) else {
    let role: String? = attribute(found, kAXRoleAttribute)
    return (role != (kAXApplicationRole as String), code)
  }
  let shown = CGRect(x: box["x"]!, y: box["y"]!, width: box["width"]!, height: box["height"]!)
  return (shown.contains(point), code)
}

func topWindow(at point: CGPoint) -> (pid: pid_t, number:CGWindowID, bounds: CGRect, title: String?, over: [String: Any]?)? {
  guard
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]]
  else { return nil }
  var asked: [pid_t: (covers: Bool, code: Int)] = [:]
  for window in list {
    guard let pid = window[kCGWindowOwnerPID as String] as? pid_t,
      let layer = window[kCGWindowLayer as String] as? Int,
      let boundsInfo = window[kCGWindowBounds as String] as? NSDictionary,
      let bounds = CGRect(dictionaryRepresentation: boundsInfo),
      bounds.contains(point)
    else { continue }
    let alpha = window[kCGWindowAlpha as String] as? Double ?? 1
    if alpha <= 0.01 { continue }
    // Only the transparent picker floats at pop-up menu level. Ordinary Rakazo
    // windows still occlude whatever is behind them.
    if pid == ownPid && layer == Int(CGWindowLevelForKey(.popUpMenuWindow)) { continue }
    var over: [String: Any]?
    if pid != ownPid && layer > Int(CGWindowLevelForKey(.floatingWindow)) {
      let answer = asked[pid] ?? overlayCovers(pid, point)
      asked[pid] = answer
      if !answer.covers { continue }
      over = [
        "layer": layer, "ax": answer.code,
        "owner": window[kCGWindowOwnerName as String] as? String ?? "",
      ]
    }
    guard let number = window[kCGWindowNumber as String] as? CGWindowID else { continue }
    return (pid, number, bounds, window[kCGWindowName as String] as? String, over)
  }
  return nil
}

func rectInfo(_ rect: CGRect) -> [String: Double] {
  ["x": rect.origin.x, "y": rect.origin.y, "width": rect.width, "height": rect.height]
}

// A shortcut targets the active app even when a menu or overlay covers the pointer.
func focusedApp(_ id: Int) {
  if screenLocked() { return emit(["id": id, "status": "locked"]) }
  guard AXIsProcessTrusted() else { return emit(["id": id, "status": "denied"]) }
  guard let app = NSWorkspace.shared.frontmostApplication,
    let appId = app.bundleIdentifier, !appId.isEmpty
  else { return emit(["id": id, "status": "none"]) }
  let pid = app.processIdentifier
  if pid == ownPid { return emit(["id": id, "status": "own"]) }
  let ax = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(ax, 0.2)
  guard let window: AXUIElement = attribute(ax, kAXFocusedWindowAttribute),
    let bounds = frame(of: window), app.isActive
  else { return emit(["id": id, "status": "none"]) }
  let focused: AXUIElement? = attribute(ax, kAXFocusedUIElementAttribute)
  let title: String? = attribute(window, kAXTitleAttribute)
  let info: [String: Any] = [
    "pid": Int(pid), "appId": appId, "app": app.localizedName ?? appId,
    "title": bounded(title) ?? "", "frame": bounds,
  ]
  emit(["id": id, "status": "ok", "window": info,
        "chain": [["protected": focused.map(isProtected) ?? false]]])
}

func hit(_ id: Int, _ x: Double, _ y: Double) {
  if screenLocked() { return emit(["id": id, "status": "locked"]) }
  guard AXIsProcessTrusted() else { return emit(["id": id, "status": "denied"]) }
  let point = CGPoint(x: x, y: y)
  guard let window = topWindow(at: point) else { return emit(["id": id, "status": "none"]) }
  if window.pid == ownPid { return emit(["id": id, "status": "own"]) }
  if let over = window.over { return emit(["id": id, "status": "ambiguous", "over": over]) }
  let app = NSRunningApplication(processIdentifier: window.pid)
  var reply: [String: Any] = [
    "id": id,
    "status": "ok",
    "window": [
      "pid": Int(window.pid),
      "path": app?.bundleURL?.path ?? "",
      "appId": app?.bundleIdentifier ?? app?.executableURL?.lastPathComponent ?? "",
      "app": app?.localizedName ?? "",
      "title": window.title ?? "",
      "frame": rectInfo(window.bounds),
    ] as [String: Any],
  ]
  let appElement = AXUIElementCreateApplication(window.pid)
  AXUIElementSetMessagingTimeout(appElement, 0.25)
  var found: AXUIElement?
  guard AXUIElementCopyElementAtPosition(appElement, Float(x), Float(y), &found) == .success,
    var element = found
  else {
    reply["status"] = "error"
    return emit(reply)
  }
  var elementPid: pid_t = 0
  AXUIElementGetPid(element, &elementPid)
  if elementPid != window.pid {
    reply["status"] = "error"
    return emit(reply)
  }
  guard let owner: AXUIElement = attribute(element, kAXWindowAttribute),
    let box = frame(of: owner), let wx = box["x"], let wy = box["y"],
    let width = box["width"], let height = box["height"],
    abs(wx - window.bounds.minX) < 2, abs(wy - window.bounds.minY) < 2,
    abs(width - window.bounds.width) < 2, abs(height - window.bounds.height) < 2
  else {
    reply["status"] = "error"
    return emit(reply)
  }
  if let title: String = attribute(owner, kAXTitleAttribute), !title.isEmpty,
    var info = reply["window"] as? [String: Any] {
    info["title"] = bounded(title)
    reply["window"] = info
  }
  var chain: [AXUIElement] = []
  var web: AXUIElement?
  for _ in 0..<64 {
    if isProtected(element) {
      reply["chain"] = [["protected": true]]
      return emit(reply)
    }
    if CFEqual(element, owner) { break }
    let role: String? = attribute(element, kAXRoleAttribute)
    if role == "AXWebArea" && web == nil { web = element }
    if chain.count < maxChain { chain.append(element) }
    guard let parent: AXUIElement = attribute(element, kAXParentAttribute) else { break }
    element = parent
  }
  guard CFEqual(element, owner) else {
    reply["status"] = "error"
    return emit(reply)
  }
  reply["chain"] = chain.map(describe)
  if let web {
    if let title: String = attribute(web, kAXTitleAttribute) { reply["pageTitle"] = String(title.prefix(200)) }
    if let url: URL = attribute(web, "AXURL"), url.absoluteString.utf16.count <= 2048 {
      reply["pageUrl"] = url.absoluteString
    }
  }
  emit(reply)
}

func windows(_ id: Int, _ rect: CGRect) {
  if screenLocked() { return emit(["id": id, "status": "locked"]) }
  guard
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]]
  else { return emit(["id": id, "status": "error"]) }
  var found: [[String: Any]] = []
  var checked: [pid_t: Bool] = [:]
  let trusted = AXIsProcessTrusted()
  guard list.count <= 512 else { return emit(["id": id, "status": "error"]) }
  for window in list {
    guard let pid = window[kCGWindowOwnerPID as String] as? pid_t, pid != ownPid,
      let boundsInfo = window[kCGWindowBounds as String] as? NSDictionary,
      let bounds = CGRect(dictionaryRepresentation: boundsInfo),
      bounds.intersects(rect)
    else { continue }
    if (window[kCGWindowAlpha as String] as? Double ?? 1) <= 0.01 { continue }
    let app = NSRunningApplication(processIdentifier: pid)
    if trusted && checked[pid] == nil { checked[pid] = guarded(pid, rect) }
    found.append([
      "protected": checked[pid] ?? false,
      "pid": Int(pid),
      "appId": app?.bundleIdentifier ?? app?.executableURL?.lastPathComponent ?? "",
      "app": app?.localizedName ?? "",
      "title": window[kCGWindowName as String] as? String ?? "",
      "frame": rectInfo(bounds),
    ])
  }
  emit(["id": id, "status": "ok", "windows": found])
}

// Locate a uniquely named visible control without moving the pointer or reading its value.
func highlight(_ id: Int, _ pid: pid_t, _ label: String, _ number: CGWindowID) {
  let none: [String: Any] = ["id": id, "status": "none"]
  guard pid > 0, pid != ownPid, !screenLocked(), AXIsProcessTrusted(), !label.isEmpty else {
    return emit(none)
  }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.15)
  guard var stack = elements(app, kAXWindowsAttribute) else { return emit(none) }
  var match: CGRect?
  var seen = 0
  while let item = stack.popLast() {
    seen += 1
    if seen > maxGuard { return emit(none) }
    if isProtected(item) { continue }
    let title: String? = attribute(item, kAXTitleAttribute)
    let name: String? = attribute(item, kAXDescriptionAttribute)
    if title == label || name == label, let box = frame(of: item) {
      let rect = CGRect(x: box["x"]!, y: box["y"]!, width: box["width"]!, height: box["height"]!)
      if !rect.isEmpty, let top = topWindow(at: CGPoint(x: rect.midX, y: rect.midY)),
        top.pid == pid, top.number == number, top.over == nil, top.bounds.contains(rect)
      {
        if match != nil { return emit(none) }
        match = rect
      }
    }
    stack.append(contentsOf: elements(item, kAXChildrenAttribute) ?? [])
  }
  guard let match else { return emit(none) }
  emit(["id": id, "status": "ok", "frame": rectInfo(match)])
}

func liveWindow(_ pid: pid_t, _ number: CGWindowID) -> AXUIElement? {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 0.15)
  guard let info = (CGWindowListCopyWindowInfo(.optionIncludingWindow, number)
      as? [[String: Any]])?.first,
    info[kCGWindowOwnerPID as String] as? pid_t == pid,
    let bounds = info[kCGWindowBounds as String] as? NSDictionary,
    let rect = CGRect(dictionaryRepresentation: bounds),
    let windows = elements(app, kAXWindowsAttribute) else { return nil }
  let matches = windows.filter { frame(of: $0) == rectInfo(rect) }
  return matches.count == 1 ? matches.first : nil
}

// The driver can present placeholder text as a value. Check the actual AX value
// on the same element we write, without focusing it or sending keystrokes.
func fillEmptyField(_ request: [String: Any]) -> Bool {
  guard let pid = request["pid"] as? pid_t, pid > 0, pid != ownPid,
    let number = request["window"] as? CGWindowID,
    let label = request["label"] as? String, !label.isEmpty,
    let value = request["value"] as? String, !value.isEmpty, value.utf16.count <= 500,
    !screenLocked(), AXIsProcessTrusted(), let root = liveWindow(pid, number)
  else { return false }
  var stack = [root]
  var field: AXUIElement?
  let deadline = ProcessInfo.processInfo.systemUptime + 0.8
  var seen = 0
  while let item = stack.popLast() {
    seen += 1
    guard seen <= maxGuard, ProcessInfo.processInfo.systemUptime < deadline,
      !isProtected(item), let children = elements(item, kAXChildrenAttribute)
    else { return false }
    stack.append(contentsOf: children)
    guard let role: String = attribute(item, kAXRoleAttribute), role == kAXTextFieldRole,
      let name: String = attribute(item, kAXDescriptionAttribute), name == label
    else { continue }
    guard field == nil else { return false }
    field = item
  }
  guard let field, let box = frame(of: field),
    let top = topWindow(at: CGPoint(x: box["x"]! + box["width"]! / 2, y: box["y"]! + box["height"]! / 2)),
    top.pid == pid, top.number == number, top.over == nil,
    let owner: AXUIElement = attribute(field, kAXWindowAttribute), CFEqual(owner, root),
    !screenLocked(), !isProtected(field),
    let previous: String = attribute(field, kAXValueAttribute), previous.isEmpty
  else { return false }
  return AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, value as CFString) == .success
}

// Read locally without replacing the driver's numbered snapshot. Skip images if the
// capture cannot be matched to one accessible window or the scan is incomplete.
func liveText(_ pid: pid_t, _ number: CGWindowID) -> String? {
  guard let root = liveWindow(pid, number) else { return nil }
  var stack = [root]
  var text = ""
  var remaining = 128_000
  var seen = 0
  while let item = stack.popLast() {
    seen += 1
    guard seen <= maxGuard, !isProtected(item),
      let children = elements(item, kAXChildrenAttribute) else { return nil }
    for name in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute] {
      var value: CFTypeRef?
      switch AXUIElementCopyAttributeValue(item, name as CFString, &value) {
      case .success:
        if let string = value as? String {
          remaining -= string.utf16.count + 1
          guard remaining >= 0 else { return nil }
          text += string + "\n"
        }
      case .attributeUnsupported, .noValue, .notImplemented: break
      default: return nil
      }
    }
    stack.append(contentsOf: children)
  }
  return seen > 1 && !text.isEmpty ? text : nil
}

// The accessibility tree can change after capture. Inspect the actual encoded image too.
func frameText(_ jpeg: Data) throws -> String? {
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.usesLanguageCorrection = false
  try VNImageRequestHandler(data: jpeg, options: [:]).perform([request])
  guard let lines = request.results else { return nil }
  let candidates = lines.flatMap { $0.topCandidates(3).map { $0.string } }
  return candidates.joined(separator: "\n")
}

// The live session only gets changed frames of this exact window. Never capture a display.
@available(macOS 13, *)
final class LiveWindow: NSObject, SCStreamOutput, SCStreamDelegate {
  private let context = CIContext()
  private var previous: Data?
  private var target: (pid_t, CGWindowID)?
  private var stream: SCStream?

  func start(pid: pid_t, windowID: CGWindowID) async throws {
    guard !screenLocked(), CGPreflightScreenCaptureAccess(), pid != ownPid else { exit(1) }
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    guard let window = content.windows.first(where: {
      $0.windowID == windowID && $0.owningApplication?.processID == pid
    }) else { exit(1) }
    target = (pid, windowID)
    let config = SCStreamConfiguration()
    let scale = min(1, 1024 / max(1, window.frame.width, window.frame.height))
    config.width = max(1, Int(window.frame.width * scale))
    config.height = max(1, Int(window.frame.height * scale))
    config.showsCursor = false
    config.minimumFrameInterval = CMTime(value: 1, timescale: 2)
    config.queueDepth = 3
    let capture = SCStream(filter: SCContentFilter(desktopIndependentWindow: window),
                           configuration: config, delegate: self)
    stream = capture
    try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: DispatchQueue(label: "frames"))
    try await capture.startCapture()
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) { exit(0) }

  func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer,
              of type: SCStreamOutputType) {
    if screenLocked() { exit(0) }
    guard let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
      as? [[SCStreamFrameInfo: Any]])?.first,
      let status = info[.status] as? Int, status == SCFrameStatus.complete.rawValue,
      let buffer = sample.imageBuffer,
      let jpeg = context.jpegRepresentation(of: CIImage(cvPixelBuffer: buffer),
        colorSpace: CGColorSpaceCreateDeviceRGB(), options: [
          CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): 0.65
        ]),
      jpeg.count < 512 * 1024, jpeg != previous else { return }
    guard let (pid, number) = target, let text = liveText(pid, number),
      let recognized = try? frameText(jpeg), !screenLocked() else { exit(0) }
    previous = jpeg
    emit(["jpeg": jpeg.base64EncodedString(), "text": text, "recognized": recognized])
    fflush(stdout)
  }
}

if CommandLine.arguments.count == 4, CommandLine.arguments[1] == "--control" {
  guard let pid = pid_t(CommandLine.arguments[2]), let number = CGWindowID(CommandLine.arguments[3]) else { exit(1) }
  runControl(pid, number)
}

if CommandLine.arguments.count == 4, CommandLine.arguments[1] == "--live-window" {
  guard #available(macOS 13, *), let pid = pid_t(CommandLine.arguments[2]),
    let windowID = CGWindowID(CommandLine.arguments[3]) else { exit(1) }
  DispatchQueue.global().async {
    while readLine() != nil {}
    exit(0)
  }
  let window = LiveWindow()
  Task {
    do { try await window.start(pid: pid, windowID: windowID) }
    catch { exit(1) }
  }
  withExtendedLifetime(window) { dispatchMain() }
}

// Navigation is constrained to Maps. Never accept a URL or a shell command from the model.
func mapsURL(_ request: [String: Any]) -> URL? {
  guard var parts = URLComponents(string: "https://www.google.com/maps") else { return nil }
  if let route = request["route"] {
    guard let points = route as? [String: String],
      let origin = points["origin"], let destination = points["destination"],
      !origin.isEmpty, !destination.isEmpty, origin.count <= 120, destination.count <= 120
    else { return nil }
    parts.path = "/maps/dir/"
    parts.queryItems = [URLQueryItem(name: "api", value: "1"),
      URLQueryItem(name: "origin", value: origin), URLQueryItem(name: "destination", value: destination)]
  }
  return parts.url
}

func openMaps(_ request: [String: Any]) -> NSRunningApplication? {
  guard !screenLocked(), let url = mapsURL(request),
    let chrome = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") else { return nil }
  return launch(chrome, opening: url)
}

func launch(_ application: URL, opening url: URL? = nil) -> NSRunningApplication? {
  guard !screenLocked() else { return nil }
  let config = NSWorkspace.OpenConfiguration()
  config.activates = false
  var result: NSRunningApplication?
  var done = false
  let completion: (NSRunningApplication?, Error?) -> Void = { app, _ in
    DispatchQueue.main.async { result = app; done = true }
  }
  if let url {
    NSWorkspace.shared.open([url], withApplicationAt: application, configuration: config, completionHandler: completion)
  } else {
    NSWorkspace.shared.openApplication(at: application, configuration: config, completionHandler: completion)
  }
  // A cold browser launch can take several seconds. Return on completion even for warm launches.
  let end = Date().addingTimeInterval(8)
  while !done && Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.02)) }
  return result
}

// Resolve an exact app name locally. Never pass dictated text to a shell or use it as a path.
func switchApp(_ name: String, bot: String) -> NSRunningApplication? {
  guard !screenLocked(), !name.isEmpty, name.count <= 120 else { return nil }
  func matches(_ value: String?) -> Bool {
    value?.localizedCaseInsensitiveCompare(name) == .orderedSame
  }
  // Notes is a command in a menu-bar app, not a separate application bundle.
  if matches("Raycast Notes") {
    // The deep link toggles Notes. Keep an existing editor in place.
    if let running = NSRunningApplication.runningApplications(withBundleIdentifier: "com.raycast.macos").first {
      let ax = AXUIElementCreateApplication(running.processIdentifier)
      AXUIElementSetMessagingTimeout(ax, 0.2)
      if let notes = elements(ax, kAXWindowsAttribute)?.first(where: {
        let title: String? = attribute($0, kAXTitleAttribute)
        return title == "Notes"
      }) {
        guard !isProtected(notes) else { return nil }
        return running
      }
    }
    guard let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.raycast.macos"),
      let command = URL(string: "raycast://extensions/raycast/raycast-notes/raycast-notes")
    else { return nil }
    _ = NSApplication.shared
    guard allowForeground(bot: bot, target: name, valid: { !screenLocked() }) == "ok" else { return nil }
    return launch(app, opening: command)
  }
  let running = NSWorkspace.shared.runningApplications.filter {
    $0.activationPolicy == .regular && !$0.isTerminated &&
      (matches($0.localizedName) || matches($0.bundleURL?.deletingPathExtension().lastPathComponent))
  }
  if !running.isEmpty {
    guard running.count == 1, let app = running.first, app.processIdentifier != ownPid,
      app.bundleIdentifier != nil, app.bundleURL != nil else { return nil }
    // Leave the current Space, key window and hidden state alone.
    return app
  }
  let roots = ["/Applications", "/System/Applications", "/System/Applications/Utilities",
    "/Applications/Utilities", NSHomeDirectory() + "/Applications"]
  let installed = roots.flatMap { root in
    (try? FileManager.default.contentsOfDirectory(at: URL(fileURLWithPath: root),
      includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? []
  }.filter { $0.pathExtension == "app" && matches($0.deletingPathExtension().lastPathComponent) }
  guard installed.count == 1, let url = installed.first, !screenLocked(),
    let bundle = Bundle(url: url)?.bundleIdentifier,
    // The accessory exception below is only for the explicit Notes command.
    bundle != "com.raycast.macos",
    bundle != NSRunningApplication(processIdentifier: ownPid)?.bundleIdentifier else { return nil }
  return launch(url)
}

func canSelect(_ app: NSRunningApplication) -> Bool {
  app.activationPolicy == .regular ||
    (app.activationPolicy == .accessory && app.bundleIdentifier == "com.raycast.macos")
}

while let line = readLine(strippingNewline: true) {
  guard line.utf8.count <= 4096,
    let data = line.data(using: .utf8),
    let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
    let id = request["id"] as? Int,
    let op = request["op"] as? String
  else { continue }
  let number = { (key: String) in (request[key] as? NSNumber)?.doubleValue ?? .nan }
  // readLine blocks the main run loop. Drain pending workspace changes before
  // querying it, or a relaunched app can still have its previous process ID.
  CFRunLoopRunInMode(.defaultMode, 0, false)
  switch op {
  case "switchApp", "openMaps":
    let selected = op == "openMaps" ? openMaps(request) : (request["name"] as? String).flatMap {
      switchApp($0, bot: controlBotLabel(request["bot"] as? String))
    }
    guard let app = selected, !screenLocked(),
      app.processIdentifier != ownPid, !app.isTerminated,
      canSelect(app),
      let bundle = app.bundleIdentifier, let label = app.localizedName else {
        emit(["id": id, "status": "none"]); continue
      }
    emit(["id": id, "status": "ok", "pid": Int(app.processIdentifier), "appId": bundle, "app": label])
  case "application":
    guard let value = request["pid"] as? Int, let pid = pid_t(exactly: value), pid > 0,
      let app = NSRunningApplication(processIdentifier: pid),
      NSWorkspace.shared.runningApplications.contains(app),
      !app.isTerminated, canSelect(app),
      let bundle = app.bundleIdentifier, !bundle.isEmpty, let name = app.localizedName
    else { emit(["id": id, "status": "none"]); continue }
    emit(["id": id, "status": "ok", "pid": Int(app.processIdentifier), "appId": bundle, "app": name])
  case "fill":
    emit(["id": id, "status": fillEmptyField(request) ? "ok" : "none"])
  case "highlight":
    highlight(id, (request["pid"] as? NSNumber)?.int32Value ?? 0, request["label"] as? String ?? "", CGWindowID(request["window"] as? String ?? "") ?? 0)
  case "focusedApp":
    focusedApp(id)
  case "hit":
    let x = number("x")
    let y = number("y")
    guard x.isFinite, y.isFinite else { emit(["id": id, "status": "error"]); continue }
    hit(id, x, y)
  case "windows":
    let rect = CGRect(x: number("x"), y: number("y"), width: number("width"), height: number("height"))
    guard rect.origin.x.isFinite, rect.origin.y.isFinite, rect.width.isFinite, rect.height.isFinite
    else { emit(["id": id, "status": "error"]); continue }
    windows(id, rect)
  case "haptic":
    NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
    emit(["id": id, "status": "ok"])
  case "front":
    let front = NSWorkspace.shared.frontmostApplication
    previousApp = front?.processIdentifier == ownPid ? nil : front
    emit(["id": id, "status": "ok"])
  case "restore":
    if let app = previousApp, !app.isTerminated { app.activate(options: []) }
    previousApp = nil
    emit(["id": id, "status": "ok"])
  default:
    emit(["id": id, "status": "unsupported"])
  }
}
