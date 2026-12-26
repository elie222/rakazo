import SwiftUI

struct MessageImage: View {
  let chat: Conversation
  let key: ImageKey
  let active: Bool
  @State private var visible = false
  @State private var image: CGImage?
  @State private var unavailable = false

  var body: some View {
    let source = chat.source(for: key)
    let live = active && visible && chat.imagePage?.key == key.conversation
    Button(action: chat.open) {
      if let image {
        Image(decorative: image, scale: 2)
          .resizable().scaledToFit()
          .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
          .frame(width: 225, height: 180)
      } else if unavailable || source?.isEmpty == true {
        Label(chat.labels.open, systemImage: "arrow.up.right.square")
      } else {
        ProgressView()
          .controlSize(.small)
          .accessibilityLabel(chat.labels.loading)
          .frame(width: 225, height: 180)
      }
    }
    .buttonStyle(.plain)
    .accessibilityLabel(chat.labels.open)
    .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
    .onChange(of: live ? chat.stage : .hidden, initial: true) { _, stage in
      chat.displayImage(key, visible: stage != .hidden)
    }
    .task(id: source) {
      // The row is keyed by attachment. Keep its thumbnail through dismissal
      // even after the panel has released the much larger encoded source.
      guard let source, !source.isEmpty, image == nil else { return }
      let thumbnail = await Self.thumbnail(source)
      guard !Task.isCancelled else { return }
      image = thumbnail
      unavailable = thumbnail == nil
    }
    .onDisappear {
      chat.displayImage(key, visible: false)
      image = nil
    }
  }

  @concurrent static func thumbnail(_ source: String) async -> CGImage? {
    let maxBytes = 4 * 1024 * 1024
    // Base64 expands each three bytes to four characters, plus the data URI prefix.
    guard !Task.isCancelled, source.utf8.count <= (maxBytes + 2) / 3 * 4 + 24,
      source.hasPrefix("data:"), let comma = source.prefix(24).firstIndex(of: ","),
      source[..<comma].hasSuffix(";base64"),
      let bytes = Data(base64Encoded: String(source[source.index(after: comma)...])),
      bytes.count <= maxBytes, !Task.isCancelled
    else { return nil }
    let mime = String(source[..<comma].dropFirst(5).dropLast(7))
    return RasterThumbnail.decode(bytes, maxPixelSize: 450, mime: mime)
  }
}
