import SwiftUI

struct MessageImage: View {
  let source: String?
  let labels: Labels
  let open: () -> Void
  @State private var image: CGImage?
  @State private var unavailable = false

  var body: some View {
    Button(action: open) {
      if let image {
        Image(decorative: image, scale: 2)
          .resizable().scaledToFit()
          .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
          .frame(width: 225, height: 180)
      } else if unavailable || source?.isEmpty == true {
        Label(labels.open, systemImage: "arrow.up.right.square")
      } else {
        ProgressView()
          .controlSize(.small)
          .accessibilityLabel(labels.loading)
          .frame(width: 225, height: 180)
      }
    }
    .buttonStyle(.plain)
    .accessibilityLabel(labels.open)
    .task(id: source) {
      // The row is keyed by attachment. Keep its thumbnail through dismissal
      // even after the panel has released the much larger encoded source.
      guard let source, !source.isEmpty, image == nil else { return }
      let thumbnail = await Self.thumbnail(source)
      guard !Task.isCancelled else { return }
      image = thumbnail
      unavailable = thumbnail == nil
    }
    .onDisappear { image = nil }
  }

  @concurrent static func thumbnail(_ source: String) async -> CGImage? {
    let maxBytes = 4 * 1024 * 1024
    // Base64 expands each three bytes to four characters, plus the optional data URI.
    guard !Task.isCancelled, source.utf8.count <= (maxBytes + 2) / 3 * 4 + 24 else { return nil }
    var payload = source
    var mime: String?
    if source.hasPrefix("data:") {
      guard let comma = source.prefix(24).firstIndex(of: ","),
        source[..<comma].hasSuffix(";base64")
      else { return nil }
      mime = String(source[..<comma].dropFirst(5).dropLast(7))
      payload = String(source[source.index(after: comma)...])
    }
    guard let bytes = Data(base64Encoded: payload), bytes.count <= maxBytes, !Task.isCancelled
    else { return nil }
    return RasterThumbnail.decode(bytes, maxPixelSize: 450, mime: mime)
  }
}
