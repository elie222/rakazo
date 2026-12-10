import SwiftUI
import UIKit
import WidgetKit

/// A path written by lib/widgets/unit-path.ts: absolute M, L, Q, C and Z commands in a unit
/// square, as space-separated tokens, scaled here into the shape's frame.
struct UnitPath: Shape {
  let tokens: [String]

  init(_ paths: String...) {
    tokens = paths.joined(separator: " ").split(separator: " ").map(String.init)
  }

  func path(in rect: CGRect) -> Path {
    var path = Path()
    var index = 0
    func point() -> CGPoint? {
      guard index + 1 < tokens.count, let x = Double(tokens[index]), let y = Double(tokens[index + 1])
      else { return nil }
      index += 2
      return CGPoint(x: rect.minX + x * rect.width, y: rect.minY + y * rect.height)
    }
    while index < tokens.count {
      let op = tokens[index]
      index += 1
      switch op {
      case "M": if let to = point() { path.move(to: to) }
      case "L": if let to = point() { path.addLine(to: to) }
      case "Q":
        if let control = point(), let to = point() { path.addQuadCurve(to: to, control: control) }
      case "C":
        if let one = point(), let two = point(), let to = point() {
          path.addCurve(to: to, control1: one, control2: two)
        }
      case "Z": path.closeSubpath()
      default: return path
      }
    }
    return path
  }
}

extension Color {
  /// A "#RRGGBB" colour from the snapshot; anything else is grey.
  init(hex: String?) {
    let digits = (hex ?? "").trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    let parsed = digits.count == 6 ? UInt64(digits, radix: 16) : nil
    let value = parsed ?? 0x8E8E93
    self.init(
      red: Double((value >> 16) & 0xFF) / 255, green: Double((value >> 8) & 0xFF) / 255,
      blue: Double(value & 0xFF) / 255)
  }
}

/// The bot's own avatar: its drawn body and eyes, its photo, or a circle of its colour.
struct BotAvatar: View {
  @Environment(\.widgetRenderingMode) private var renderingMode
  let avatar: BotsSnapshot.Avatar?
  let paths: [String: String]

  var body: some View {
    switch avatar?.kind {
    case .art?:
      if let avatar, let body = avatar.body.flatMap({ paths[$0] }) {
        if renderingMode == .fullColor {
          ZStack {
            UnitPath(body).fill(Color(hex: avatar.fill))
            UnitPath(avatar.eyes ?? "").fill(Color(hex: avatar.eyeInk))
          }
          // Cropped to its box, as the notification's view box crops it.
          .clipped()
        } else {
          // Tinted and accented Home Screens, and the Lock Screen: one tone, the eyes cut out.
          UnitPath(body, avatar.eyes ?? "").fill(style: FillStyle(eoFill: true)).clipped()
            .widgetAccentable()
        }
      } else {
        plain
      }
    case .image?:
      if let image = photo {
        Image(uiImage: image).resizable().scaledToFill().clipShape(Circle())
      } else {
        plain
      }
    default: plain
    }
  }

  private var plain: some View {
    Circle().fill(Color(hex: avatar?.color)).widgetAccentable()
  }

  private var photo: UIImage? {
    guard let file = avatar?.file, let directory = BotsSnapshot.imagesDirectory else { return nil }
    return UIImage(contentsOfFile: directory.appendingPathComponent(file).path)
  }
}
