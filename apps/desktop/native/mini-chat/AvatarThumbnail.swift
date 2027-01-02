import Foundation
import ImageIO
import UniformTypeIdentifiers

enum AvatarThumbnail {
  static func decode(_ data: Data) -> CGImage? {
    guard data.count <= 150_000 else { return nil }
    return RasterThumbnail.decode(data, maxPixelSize: 120)
  }
}

enum RasterThumbnail {
  // Bound the decoded image, apply camera orientation and use only the first frame.
  static func decode(_ data: Data, maxPixelSize: Int, mime: String? = nil) -> CGImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
      let type = CGImageSourceGetType(source) as String?,
      let format = [UTType.png, .jpeg, .webP, .gif].first(where: { $0.identifier == type }),
      mime == nil || mime == format.preferredMIMEType,
      let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = info[kCGImagePropertyPixelWidth] as? Int,
      let height = info[kCGImagePropertyPixelHeight] as? Int,
      (1...8192).contains(width), (1...8192).contains(height),
      width * height <= 32_000_000
    else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
      kCGImageSourceShouldCacheImmediately: true,
    ]
    return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
  }
}
