import AppKit

// Verification links this executable in place of the interactive system picker.
@main
enum RegionFixture {
    static func main() throws {
        try selectRegion(in: URL(fileURLWithPath: FileManager.default.currentDirectoryPath)) { raw in
            let image = NSImage(size: NSSize(width: 420, height: 160))
            image.lockFocus()
            NSColor.white.setFill()
            NSRect(x: 0, y: 0, width: 420, height: 160).fill()
            ("Project notes" as NSString).draw(at: CGPoint(x: 22, y: 97), withAttributes:
                [.font: NSFont.boldSystemFont(ofSize: 33), .foregroundColor: NSColor.black])
            ("Friday · Launch checklist" as NSString).draw(at: CGPoint(x: 22, y: 55), withAttributes:
                [.font: NSFont.systemFont(ofSize: 24), .foregroundColor: NSColor.darkGray])
            image.unlockFocus()
            guard let data = image.tiffRepresentation,
                  let png = NSBitmapImageRep(data: data)?.representation(using: .png, properties: [:])
            else { throw CocoaError(.fileWriteUnknown) }
            try png.write(to: raw)
            return true
        }
    }
}
