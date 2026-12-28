import SwiftUI

// One presentation drives the glass, composer, avatar and summary.
@Animatable struct MenuFlight: Equatable {
  // AppKit's wheel targets and SwiftUI's scroll clips share the same insets.
  static let panelWidth: CGFloat = 410
  static let chatWidth: CGFloat = 354
  static let maxHeight: CGFloat = 500
  static let minPreviewHeight: CGFloat = 78
  static let minReplyHeight: CGFloat = 126
  private static let previewWidth: CGFloat = 316
  private static let replyWidth: CGFloat = 334
  private static let replySpace = minReplyHeight - minPreviewHeight
  static let menuGap: CGFloat = 7
  static let padding: CGFloat = 11
  static let composerHeight: CGFloat = 42
  static let composerInset = composerHeight + padding
  static let editorLine: CGFloat = 17
  static let editorInset = (composerHeight - editorLine) / 2
  static let attachmentHeight: CGFloat = 52
  static let attachmentRow = attachmentHeight + 9
  static let noticeRow: CGFloat = 24
  static let chatHeader: CGFloat = 76
  // The blur behind the portraits has faded out by here.
  static let chatFade = chatHeader + 36
  static let chatFooter = composerInset + padding
  static let transcriptInset: CGFloat = 14
  static let transcriptWidth = chatWidth - 2 * transcriptInset
  static let titleHeight: CGFloat = 16
  static let titleSpacing: CGFloat = 5
  static let previewHeader = padding + titleHeight + titleSpacing
  static let previewInsets = previewHeader + padding

  static let preview = MenuFlight(visible: 1)
  static let reply = MenuFlight(visible: 1, composing: 1)
  static let chat = MenuFlight(visible: 1, expanded: 1, composing: 1)

  static let closeTime = 0.39
  static let openMotion = Animation.spring(duration: 0.52, bounce: 0.29)
  var visible: CGFloat = 0
  var expanded: CGFloat = 0
  var composing: CGFloat = 0
  var extraHeight: CGFloat = 0
  // Attachments and extra lines extend the composer upward.
  var composerGrowth: CGFloat = 0
  var position: CGFloat = 0
  @AnimatableIgnored var chatHeight = MenuFlight.maxHeight

  // The three stops are cumulative. During a direct open or close they
  // advance together, so the sheet keeps its layout under the reveal mask.
  private func fraction(_ value: CGFloat) -> CGFloat {
    visible > 0 ? min(1, max(0, value / visible)) : 0
  }
  var expansion: CGFloat {
    // A horizontal spring can inherit subpixel drift from a just-finished
    // vertical transition. All layers must agree on the settled endpoint.
    let value = fraction(expanded)
    if value < 0.001 { return 0 }
    if value > 0.999 { return 1 }
    return value
  }
  var composer: CGFloat { fraction(composing) }
  var width: CGFloat {
    Self.previewWidth + (Self.replyWidth - Self.previewWidth) * composer
      + (Self.chatWidth - Self.replyWidth) * expansion
  }
  // Even with the reply field visible, a compact notification must fit.
  static func previewLimit(in height: CGFloat) -> CGFloat {
    height - Self.replySpace
  }
  var previewHeight: CGFloat {
    min(
      Self.previewLimit(in: chatHeight) - composerGrowth * composer,
      Self.minPreviewHeight + extraHeight)
  }
  var footer: CGFloat { Self.chatFooter + composerGrowth }
  var transcriptHeight: CGFloat { chatHeight - Self.chatHeader - footer }
  var composerInset: CGFloat { Self.composerInset + composerGrowth }
  var composerSpace: CGFloat { composerInset * composer }
  var composerTop: CGFloat { height - 26 * (1 - composer) - composerSpace }
  var height: CGFloat {
    let compact = previewHeight + (Self.replySpace + composerGrowth) * composer
    return compact + (chatHeight - compact) * expansion
  }

  private func smooth(_ value: CGFloat, _ start: CGFloat, _ end: CGFloat) -> CGFloat {
    let t = min(1, max(0, (value - start) / (end - start)))
    return t * t * (3 - 2 * t)
  }

  // A spring supplies the velocity. Let size lead the drop, then settle the
  // portrait by at most 2.5 points without moving sideways past the target.
  private var iconProgress: CGFloat { max(0, expanded) * smooth(visible, 0.03, 0.12) }
  var travel: CGFloat {
    let t = iconProgress
    return min(1.045, t * (0.55 + 0.45 * t))
  }
  var size: CGFloat {
    let t = min(1.06, iconProgress)
    return 18 + 22 * t * (1.42 - 0.42 * t)
  }
  var sideways: CGFloat { smooth(iconProgress, 0, 1) }
  var arrow: CGFloat { smooth(travel, 0.38, 0.78) }
  var row: CGFloat { smooth(travel, 0.22, 0.84) }
  var summary: CGFloat { 1 - smooth(expansion, 0, 0.17) }
  var messages: CGFloat { smooth(expansion, 0.02, 0.52) }
  var movingBubble: Bool { expansion > 0 && expansion < 1 }
  var bubbleTop: CGFloat { 30 + (Self.chatHeader - 30) * smooth(expansion, 0, 0.32) }

  func bubbleFrame(from source: CGRect, to row: CGRect?) -> CGRect {
    // The transcript is bottom-aligned in a growing viewport. Resolve the
    // destination at full size before applying the finger's progress once.
    let lastBottom = chatHeight - footer - Self.padding
    let end =
      row?.offsetBy(
        dx: (Self.chatWidth - width) / 2, dy: chatHeight - height
      )
      ?? CGRect(
        x: Self.transcriptInset, y: lastBottom - source.height, width: source.width,
        height: source.height)
    func mix(_ from: CGFloat, _ to: CGFloat) -> CGFloat { from + (to - from) * expansion }
    var frame = CGRect(
      x: mix(source.minX, end.minX), y: mix(source.minY, end.minY),
      width: mix(source.width, end.width), height: mix(source.height, end.height))
    // A later message or typing indicator can already be below this reply.
    // Join its scroll position before those rows become visible.
    if let row, end.maxY < lastBottom - 1 {
      frame.origin.y -= max(0, frame.maxY - row.maxY) * smooth(expansion, 0, 0.3)
    }
    return frame
  }
  var sheet: CGFloat { smooth(visible, 0.08, 0.62) }
  func portrait(logo: Bool) -> CGFloat { smooth(visible, 0.03, logo ? 0.44 : 0.69) }
  var atTray: Bool { visible <= 0.03 }
  var remainingCloseTime: TimeInterval { atTray ? 0 : Self.closeTime * min(1, visible) }
}

struct MenuMark: View {
  static let mark: NSImage? = {
    let resources = URL(filePath: CommandLine.arguments[0])
      .deletingLastPathComponent().deletingLastPathComponent()
    // Unlike a bundle lookup, contentsOf: does not load the @2x sibling.
    #if NATIVE_MENU_CHAT
    let directories = ["Resources/app-icons"]
    #else
    let directories = ["app-icons", "../assets/app-icons"]
    #endif
    for directory in directories {
      let folder = resources.appending(path: directory)
      guard let mark = NSImage(contentsOf: folder.appending(path: "QuickAskTemplate.png"))
      else { continue }
      if let retina = NSImage(contentsOf: folder.appending(path: "QuickAskTemplate@2x.png")) {
        mark.addRepresentations(retina.representations)
      }
      return mark
    }
    return nil
  }()

  var body: some View {
    if let mark = Self.mark {
      Image(nsImage: mark).renderingMode(.template)
        .resizable().scaledToFit().frame(width: 18, height: 18)
        .foregroundStyle(.primary)
    }
  }
}

struct MenuBackdrop: View {
  let flight: MenuFlight

  var body: some View {
    Capsule()
      .fill(.primary.opacity(0.13 * flight.visible))
      .frame(width: 29, height: 22)
      .scaleEffect(0.75 + 0.25 * flight.visible)
      .overlay {
        Image(systemName: "chevron.up")
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(.primary)
          .shadow(color: .black.opacity(0.6), radius: 1)
          .opacity(flight.arrow).scaleEffect(0.64 + 0.36 * flight.arrow)
      }
      .allowsHitTesting(false)
      .accessibilityHidden(true)
  }
}

struct SheetArrival: ViewModifier {
  let flight: MenuFlight
  let top: CGFloat
  let iconOffset: CGFloat

  func body(content: Content) -> some View {
    let width = flight.width
    let height = flight.height
    let sheet = flight.sheet
    let open = 1 - pow(1 - min(1, max(0, flight.visible)), 1.6)
    let shape = RoundedRectangle(cornerRadius: 28, style: .continuous)
    let window = max(20, height * open)
    Color.clear
      .frame(width: width, height: window)
      .glassEffect(.regular, in: shape)
      .shadow(color: .black.opacity(0.16), radius: 16, y: 8)
      .shadow(color: .black.opacity(0.10), radius: 3, y: 2)
      .overlay(alignment: .top) {
        content.frame(width: width, height: height, alignment: .top)
          .frame(height: window, alignment: .top)
          .opacity(sheet)
          .clipShape(shape)
      }
      .opacity(sheet)
      .scaleEffect(0.84 + 0.16 * sheet, anchor: .top)
      .offset(x: iconOffset * (1 - sheet), y: top - (1 - sheet) * 17)
  }
}
