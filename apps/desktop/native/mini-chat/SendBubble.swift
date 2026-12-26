import SwiftUI

struct SendFlight: Equatable {
  let progress: CGFloat

  static let settled = SendFlight(progress: 1)

  init(progress: CGFloat) { self.progress = progress }
  init(start: Date?, now: Date) {
    progress = start.map { min(1, max(0, now.timeIntervalSince($0) / 0.36)) } ?? 1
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
  let text: String
  let top: CGFloat

  var body: some View {
    if let source = bounds.composer, let destination = bounds.outgoing {
      GeometryReader { geometry in
        let start = geometry[source]
        let row = geometry[destination]
        // Grow very long messages from the bottom, revealing just the
        // visible lines instead of scrolling the entire text past the user.
        let tall = row.minY < top && row.height > geometry.size.height / 2
        let end =
          tall
          ? CGRect(x: row.minX, y: top - 18, width: row.width, height: max(36, row.maxY - top + 18))
          : row
        let frame = flight.frame(from: start, to: end)
        let shape = RoundedRectangle(cornerRadius: 21 - 3 * flight.rise, style: .continuous)
        let field = bounds.field.map { geometry[$0] } ?? start
        let dx =
          (field.minX - start.minX) * (1 - flight.rise) + MessageBubble.horizontal * flight.rise
        let dy =
          (field.minY - start.minY) * (1 - flight.rise) + MessageBubble.vertical * flight.rise
        Text(verbatim: text)
          .modifier(BubbleText(outgoing: true))
          .frame(width: max(0, end.width - 2 * MessageBubble.horizontal), alignment: .leading)
          .frame(height: max(0, frame.height - 2 * dy), alignment: tall ? .bottom : .top)
          .clipped()
          .offset(x: dx, y: dy)
          .frame(width: frame.width, height: frame.height, alignment: .topLeading)
          .background(MessageBubble.fill.opacity(flight.tint))
          .clipShape(shape)
          .offset(x: frame.minX, y: frame.minY)
      }
      .mask {
        Rectangle().padding(.top, top)
      }
      .allowsHitTesting(false)
      .accessibilityHidden(true)
    }
  }
}
