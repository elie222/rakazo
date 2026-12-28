import Foundation
import ImageIO
import UniformTypeIdentifiers

// Only the bounded, re-encoded preview may be passed to the upload client.
// The private directory lives exactly as long as Blood holds the input pipe.
func selectRegion(in root: URL = FileManager.default.temporaryDirectory, _ capture: (URL) throws -> Bool) throws {
    let files = FileManager.default
    let folder = root.appendingPathComponent("rakazo-\(UUID().uuidString)")
    try files.createDirectory(at: folder, withIntermediateDirectories: false,
                              attributes: [.posixPermissions: 0o700])
    defer { try? files.removeItem(at: folder) }
    let raw = folder.appendingPathComponent("selection.png")
    guard try capture(raw) else {
        print("cancel")
        return
    }
    let output = folder.appendingPathComponent("screen-region.png")
    let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                   kCGImageSourceThumbnailMaxPixelSize: 2048]
    guard let source = CGImageSourceCreateWithURL(raw as CFURL, nil),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
          let file = CGImageDestinationCreateWithURL(output as CFURL, UTType.png.identifier as CFString, 1, nil)
    else { return }
    CGImageDestinationAddImage(file, image, nil)
    guard CGImageDestinationFinalize(file) else { return }
    try files.removeItem(at: raw)
    try FileHandle.standardOutput.write(contentsOf: Data("\(output.path)\n".utf8))
    _ = FileHandle.standardInput.readDataToEndOfFile()
}
