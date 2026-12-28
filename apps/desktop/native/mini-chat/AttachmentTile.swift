import SwiftUI
import UniformTypeIdentifiers

// Looks the same in the composer and in a sent message, so a send only moves it.
struct AttachmentTile: View {
  let file: Attachment

  var body: some View {
    if let picture = file.thumbnail {
      let side = MenuFlight.attachmentHeight
      PictureTile(picture: picture, size: CGSize(width: side, height: side))
    } else {
      FileTile(name: file.name)
    }
  }
}

struct PictureTile: View {
  static let radius: CGFloat = 12
  let picture: CGImage
  let size: CGSize

  var body: some View {
    Image(decorative: picture, scale: 2)
      .resizable().scaledToFill()
      .frame(width: size.width, height: size.height)
      .clipShape(RoundedRectangle(cornerRadius: Self.radius, style: .continuous))
  }
}

struct FileTile: View {
  let name: String

  var body: some View {
    let type = UTType(filenameExtension: (name as NSString).pathExtension) ?? .data
    HStack(spacing: 8) {
      Image(nsImage: NSWorkspace.shared.icon(for: type)).resizable().frame(width: 30, height: 30)
      Text(verbatim: name)
        .font(.system(size: 12))
        .lineLimit(2)
        .truncationMode(.middle)
        .multilineTextAlignment(.leading)
        .foregroundStyle(.primary)
    }
    .padding(.leading, 10)
    // Leave the corner to the composer's remove button.
    .padding(.trailing, 20)
    .frame(width: 164, height: MenuFlight.attachmentHeight, alignment: .leading)
    .background(
      .background.opacity(0.5),
      in: RoundedRectangle(cornerRadius: PictureTile.radius, style: .continuous))
  }
}

struct AttachmentTray: View {
  let chat: Conversation
  let key: ConversationKey

  var body: some View {
    // Departing files stay in layout, hidden, as the start of their flight.
    let departure = chat.departure
    let files = departure?.files ?? chat.draft(key).attachments
    if !files.isEmpty {
      ScrollView(.horizontal) {
        HStack(spacing: 6) {
          ForEach(files.slots, id: \.file.id) { slot, file in
            AttachmentTile(file: file)
              .anchorPreference(key: BubbleBounds.self, value: .bounds) {
                .init(tiles: departure == nil ? [:] : [slot: $0])
              }
              .accessibilityElement()
              .accessibilityLabel(file.name)
              .help(file.name)
              .overlay(alignment: .topTrailing) {
                Button {
                  chat.detach(file.id, from: key)
                } label: {
                  Image(systemName: "xmark")
                    .font(.system(size: 8, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(width: 16, height: 16)
                    .background(.black.opacity(0.55), in: Circle())
                    .padding(3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(chat.labels.remove), \(file.name)")
                .help(chat.labels.remove)
              }
          }
        }
        .padding(.horizontal, 9)
      }
      .scrollIndicators(.never)
      .defaultScrollAnchor(.trailing, for: .sizeChanges)
      .frame(height: MenuFlight.attachmentHeight)
      .padding(.top, MenuFlight.attachmentRow - MenuFlight.attachmentHeight)
      .opacity(departure == nil ? 1 : 0)
    }
  }
}
