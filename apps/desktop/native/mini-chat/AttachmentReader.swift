import ImageIO
import UniformTypeIdentifiers

enum AttachmentSource {
  case file(URL)
  // Image data copied from another app has no name of its own.
  case picture(Data)
}

private struct Skipped: Error {
  let name: String
  var tooLarge = false
}

extension Conversation {
  func attach(_ sources: [AttachmentSource], to key: ConversationKey) {
    guard !sources.isEmpty, canAttach(key) else { return }
    let rules = self.rules
    beginReading(key)
    Task {
      var files: [Attachment] = []
      var skipped: [String] = []
      for source in sources {
        do throws(Skipped) {
          files.append(try await rules.read(source))
        } catch {
          skipped.append(
            error.tooLarge ? labels.tooLarge.replacing("{name}", with: error.name) : error.name)
        }
      }
      finishReading(key, files: files, skipped: skipped)
    }
  }
}

extension AttachmentRules {
  // Photos this large are recompressed even when their dimensions already fit.
  private static let recompressBytes = 5 * 1024 * 1024

  var contentTypes: [UTType] {
    types.keys.compactMap { UTType(filenameExtension: String($0.dropFirst())) }
  }

  @concurrent fileprivate func read(_ source: AttachmentSource) async throws(Skipped) -> Attachment {
    let name: String
    let original: Data
    switch source {
    case .file(let url):
      name = url.lastPathComponent
      guard let mime = types["." + url.pathExtension.lowercased()] else { throw Skipped(name: name) }
      // Map the file, so an oversized one is refused without loading it.
      guard let data = try? Data(contentsOf: url, options: .mappedIfSafe), !data.isEmpty else {
        throw Skipped(name: name)
      }
      original = shrink(data, mime: mime) ?? data
    case .picture(let data):
      guard let image = CGImageSourceCreateWithData(data as CFData, nil),
        let type = CGImageSourceGetType(image) as String?
      else { throw Skipped(name: "image.png") }
      let jpeg = type == UTType.jpeg.identifier
      name = jpeg ? "image.jpg" : "image.png"
      // Screenshots arrive as TIFF from many apps. Uploads accept PNG.
      let keep = jpeg || type == UTType.png.identifier
      guard let encoded = keep ? shrink(data, mime: nil) ?? data : encode(image, as: .png) else {
        throw Skipped(name: name)
      }
      original = encoded
    }
    guard original.count <= maxBytes else { throw Skipped(name: name, tooLarge: true) }
    // A mapped file can change or disappear before it is sent.
    let data = original.withUnsafeBytes { Data($0) }
    return Attachment(
      name: name, data: data, thumbnail: RasterThumbnail.decode(data, maxPixelSize: 450))
  }

  // The same policy as the web composer. Formats that can be animated keep every frame.
  private func shrink(_ data: Data, mime: String?) -> Data? {
    guard mime == nil || mime == "image/jpeg" || mime == "image/png",
      let source = CGImageSourceCreateWithData(data as CFData, nil),
      CGImageSourceGetCount(source) == 1,
      let type = CGImageSourceGetType(source).flatMap({ UTType($0 as String) }),
      type == .jpeg || type == .png,
      let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = info[kCGImagePropertyPixelWidth] as? Int,
      let height = info[kCGImagePropertyPixelHeight] as? Int
    else { return nil }
    let resize = max(width, height) > imageEdge
    guard resize || data.count >= Self.recompressBytes, let result = encode(source, as: type),
      resize || result.count < data.count
    else { return nil }
    return result
  }

  private func encode(_ source: CGImageSource, as type: UTType) -> Data? {
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: imageEdge,
    ]
    let result = NSMutableData()
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
      let destination = CGImageDestinationCreateWithData(
        result, type.identifier as CFString, 1, nil)
    else { return nil }
    CGImageDestinationAddImage(
      destination, image,
      [kCGImageDestinationLossyCompressionQuality: imageQuality] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? result as Data : nil
  }
}
