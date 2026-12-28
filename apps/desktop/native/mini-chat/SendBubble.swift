import SwiftUI

struct SendFlight: Equatable {
  let progress: CGFloat

  private static let duration: TimeInterval = 0.36
  static let settled = SendFlight(elapsed: duration)

  init(elapsed: TimeInterval) {
    progress = min(1, max(0, elapsed / Self.duration))
  }

  // Tint the field first. The left edge catches up to the text as the
  // bubble lifts, then only the vertical motion settles past its target.
  var tint: CGFloat { min(1, 0.78 + progress * 1.8) }
  var editor: CGFloat { min(1, max(0, (rise - 0.20) * 1.6)) }
  var rise: CGFloat {
    let t = min(1, max(0, (progress - 0.08) / 0.59))
    return 1 - pow(1 - t, 3) * (1 + 3 * t)
  }

  func frame(from start: CGRect, to end: CGRect) -> CGRect {
    let settle = 3 * sin(.pi * max(0, (progress - 0.38) / 0.62))
    func mix(_ a: CGFloat, _ b: CGFloat) -> CGFloat { a + (b - a) * rise }
    return CGRect(
      x: mix(start.minX, end.minX), y: mix(start.minY, end.minY) - settle,
      width: mix(start.width, end.width), height: mix(start.height, end.height))
  }
}

extension MenuFlight {
  func releasing(_ departure: Departure?, at send: SendFlight) -> MenuFlight {
    var pose = self
    if let departure { pose.composerGrowth += departure.composerGrowth * (1 - send.rise) }
    return pose
  }
}

// Reserve the real row's space progressively while keeping the destination
// at its full size and anchored to the bottom of the scroll view.
struct SendSlot: Layout {
  let fraction: CGFloat
  let limit: CGFloat

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let size = subviews[0].sizeThatFits(proposal)
    guard fraction < 1 else { return size }
    return CGSize(width: size.width, height: min(size.height, limit) * fraction)
  }

  func placeSubviews(
    in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
  ) {
    subviews[0].place(
      at: CGPoint(x: bounds.minX, y: bounds.maxY), anchor: .bottomLeading,
      proposal: ProposedViewSize(width: bounds.width, height: nil))
  }
}

struct SendBubble: View {
  let flight: SendFlight
  let bounds: BubbleBounds.Value
  let departure: Departure
  let top: CGFloat

  var body: some View {
    GeometryReader { geometry in
      // The composer already shrinks back while its contents are leaving.
      if let bar = bounds.composer.map({ geometry[$0] }) {
        let fieldTop = bar.maxY - departure.fieldHeight
        ForEach(departure.files.slots, id: \.slot) { slot, file in
          if let source = bounds.tiles[slot], let destination = bounds.landed[slot] {
            let tile = geometry[source]
            let start = CGRect(
              x: tile.minX, y: fieldTop - tile.height, width: tile.width, height: tile.height)
            let frame = flight.frame(from: start, to: geometry[destination])
            Group {
              if let picture = file.thumbnail {
                PictureTile(picture: picture, size: frame.size)
              } else {
                FileTile(name: file.name)
              }
            }
            .offset(x: frame.minX, y: frame.minY)
          }
        }
        if let destination = bounds.outgoing {
          text(
            from: CGRect(
              x: bar.minX, y: fieldTop, width: bar.width, height: departure.fieldHeight),
            field: bounds.field.map { geometry[$0].minX } ?? bar.minX,
            to: geometry[destination], in: geometry.size)
        }
      }
    }
    .mask {
      Rectangle().padding(.top, top)
    }
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }

  private func text(from start: CGRect, field: CGFloat, to row: CGRect, in size: CGSize)
    -> some View
  {
    // Grow very long messages from the bottom, revealing just the
    // visible lines instead of scrolling the entire text past the user.
    let tall = row.minY < top && row.height > size.height / 2
    let end =
      tall
      ? CGRect(x: row.minX, y: top - 18, width: row.width, height: max(36, row.maxY - top + 18))
      : row
    let frame = flight.frame(from: start, to: end)
    let dx = (field - start.minX) * (1 - flight.rise) + MessageBubble.horizontal * flight.rise
    let dy = MenuFlight.editorInset * (1 - flight.rise) + MessageBubble.vertical * flight.rise
    return Text(verbatim: departure.message.text)
      .modifier(BubbleText(outgoing: true))
      .frame(width: max(0, end.width - 2 * MessageBubble.horizontal), alignment: .leading)
      // Lines sit closer together in the field. Let the last one use the bottom inset.
      .frame(height: max(0, frame.height - (tall ? 2 : 1) * dy), alignment: tall ? .bottom : .top)
      .clipped()
      .offset(x: dx, y: dy)
      .frame(width: frame.width, height: frame.height, alignment: .topLeading)
      .background(MessageBubble.fill.opacity(flight.tint))
      .clipShape(RoundedRectangle(cornerRadius: 21 - 3 * flight.rise, style: .continuous))
      .offset(x: frame.minX, y: frame.minY)
  }
}
