import AppKit
import Carbon.HIToolbox
import ImageIO
import UniformTypeIdentifiers

/// Per-Mac entry points. The agent uses an isolated instance without touching
/// desktop shortcuts, the menu bar, privacy settings or the screen.
final class PointAsk: NSObject {
    private static let signature: OSType = 0x524B5054
    private static let chords: [String: UInt32] = [
        "Alt+Space": UInt32(optionKey),
        "Control+Alt+Space": UInt32(controlKey | optionKey),
        "Shift+Alt+Space": UInt32(shiftKey | optionKey),
    ]
    private let agent: Bool
    private var handler: EventHandlerRef?
    private var hotkey: EventHotKeyRef?
    private var item: NSStatusItem?
    private var selection: Process?
    private var shortcut = ""
    private var menu = false
    private var unavailable = false
    private var ticket = ""
    var changed: () -> Void = {}

    init(agent: Bool) {
        self.agent = agent
        super.init()
        guard !agent else { return }
        let prefs = UserDefaults.standard
        let key = prefs.string(forKey: "pointAsk.shortcut") ?? ""
        unavailable = !bind(key)
        showMenu(prefs.bool(forKey: "pointAsk.menu"))
    }

    private func bind(_ key: String) -> Bool {
        guard key.isEmpty || Self.chords[key] != nil else { return false }
        if key == shortcut { return true }
        if !agent {
            var next: EventHotKeyRef?
            if let flags = Self.chords[key] {
                if handler == nil {
                    var type = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
                    guard InstallEventHandler(GetApplicationEventTarget(), { _, event, owner in
                        guard let event, let owner else { return OSStatus(eventNotHandledErr) }
                        var id = EventHotKeyID()
                        guard GetEventParameter(event, EventParamName(kEventParamDirectObject),
                            EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size,
                            nil, &id) == noErr, id.signature == PointAsk.signature else { return OSStatus(eventNotHandledErr) }
                        Unmanaged<PointAsk>.fromOpaque(owner).takeUnretainedValue().trigger()
                        return noErr
                    }, 1, &type, Unmanaged.passUnretained(self).toOpaque(), &handler) == noErr else { return false }
                }
                let id = EventHotKeyID(signature: Self.signature, id: flags)
                guard RegisterEventHotKey(UInt32(kVK_Space), flags, id, GetApplicationEventTarget(), 0, &next) == noErr else { return false }
            }
            if let old = hotkey { UnregisterEventHotKey(old) }
            hotkey = next
        }
        shortcut = key
        return true
    }

    private func showMenu(_ enabled: Bool) {
        menu = enabled
        guard !agent else { return }
        if enabled && item == nil {
            let entry = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
            entry.button?.image = NSImage(systemSymbolName: "viewfinder", accessibilityDescription: "Point and Ask")
            entry.button?.toolTip = "Point and Ask"
            entry.button?.target = self
            entry.button?.action = #selector(trigger)
            item = entry
        } else if !enabled, let entry = item {
            NSStatusBar.system.removeStatusItem(entry)
            item = nil
        }
    }

    @objc private func trigger() {
        guard selection == nil, ticket.isEmpty else { return }
        let id = UUID().uuidString
        ticket = id
        changed()
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in
            guard let self, self.ticket == id else { return }
            self.ticket = ""
            self.changed()
            if !self.agent { NSApp.activate() }
        }
    }

    func status() -> [String: Any] {
        ["shortcut": shortcut, "menu": menu, "unavailable": unavailable, "ticket": ticket,
         "screen": !agent && CGPreflightScreenCaptureAccess()]
    }

    func configure(_ request: [String: Any]) -> Bool {
        if request["open"] as? Bool == true {
            guard !agent else { return true }
            if !CGPreflightScreenCaptureAccess(), CGRequestScreenCaptureAccess() { return true }
            let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")!
            return NSWorkspace.shared.open(url)
        }
        guard let key = request["shortcut"] as? String, let enabled = request["menu"] as? Bool,
              bind(key) else { return false }
        unavailable = false
        showMenu(enabled)
        if !agent {
            UserDefaults.standard.set(key, forKey: "pointAsk.shortcut")
            UserDefaults.standard.set(enabled, forKey: "pointAsk.menu")
        }
        changed()
        return true
    }

    func pick(_ request: [String: Any], context: ExactModuleContext, reply: ExactReply) {
        guard let trigger = request["ticket"] as? String, trigger == ticket, selection == nil else {
            return reply.send(["cancelled": true])
        }
        ticket = ""
        changed()
        let path = "app:/cache/files/composer-\(UUID().uuidString.lowercased())/screen-region.png"
        guard let output = context.file(path) else { return reply.send([:]) }
        let folder = output.deletingLastPathComponent()
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            if agent {
                let image = NSImage(size: NSSize(width: 420, height: 160))
                image.lockFocus()
                NSColor.textBackgroundColor.setFill()
                NSRect(x: 0, y: 0, width: 420, height: 160).fill()
                ("Project notes" as NSString).draw(at: CGPoint(x: 22, y: 97), withAttributes: [.font: NSFont.boldSystemFont(ofSize: 33), .foregroundColor: NSColor.textColor])
                ("Friday · Launch checklist" as NSString).draw(at: CGPoint(x: 22, y: 55), withAttributes: [.font: NSFont.systemFont(ofSize: 24), .foregroundColor: NSColor.textColor])
                image.unlockFocus()
                guard let data = image.tiffRepresentation, let png = NSBitmapImageRep(data: data)?.representation(using: .png, properties: [:]) else { return reply.send([:]) }
                try png.write(to: output, options: .atomic)
                context.wrote(path)
                return reply.send(["path": path])
            }
            let child = Process()
            let raw = folder.appendingPathComponent("selection.png")
            child.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            child.arguments = ["-i", "-s", "-x", "-t", "png", raw.path]
            child.currentDirectoryURL = folder
            child.environment = [:]
            child.standardInput = FileHandle.nullDevice
            child.standardError = FileHandle.nullDevice
            child.standardOutput = FileHandle.nullDevice
            child.terminationHandler = { [weak self] child in
                let saved = child.terminationStatus == 0 && Self.copyRegion(raw, to: output)
                let cancelled = !FileManager.default.fileExists(atPath: raw.path) && CGPreflightScreenCaptureAccess()
                try? FileManager.default.removeItem(at: raw)
                DispatchQueue.main.async {
                    self?.selection = nil
                    guard self != nil && saved else {
                        try? FileManager.default.removeItem(at: folder)
                        return reply.send(["cancelled": cancelled])
                    }
                    context.wrote(path)
                    NSApp.activate()
                    reply.send(["path": path])
                }
            }
            try child.run()
            selection = child
        } catch {
            try? FileManager.default.removeItem(at: folder)
            reply.send([:])
        }
    }

    /// Strip capture metadata and bound the image before the preview and upload.
    private static func copyRegion(_ raw: URL, to output: URL) -> Bool {
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                       kCGImageSourceThumbnailMaxPixelSize: 2048]
        guard let source = CGImageSourceCreateWithURL(raw as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              let file = CGImageDestinationCreateWithURL(output as CFURL, UTType.png.identifier as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(file, image, nil)
        return CGImageDestinationFinalize(file)
    }

    func destroy() {
        if let selection, selection.isRunning { selection.terminate() }
        selection = nil
        if let hotkey { UnregisterEventHotKey(hotkey) }
        if let handler { RemoveEventHandler(handler) }
        handler = nil
        hotkey = nil
        shortcut = ""
        showMenu(false)
    }
}
