import AppKit
import SwiftUI

// The wallpaper decides whether menu bar icons are black or white, whatever the
// system theme. AppKit reports that only to a status item in the menu bar, so
// keep an empty one at its leading edge while the panel is on screen.
@MainActor @Observable
final class MenuBarAppearance {
  // Unknown for a frame or two after the item is added.
  private(set) var scheme: ColorScheme?
  @ObservationIgnored private var item: NSStatusItem?
  @ObservationIgnored private var appearance: NSKeyValueObservation?
  @ObservationIgnored private var fallback: Task<Void, Never>?

  func start() {
    guard item == nil else { return }
    let item = NSStatusBar.system.statusItem(withLength: 0)
    self.item = item
    guard let button = item.button else { return update() }
    button.setAccessibilityElement(false)
    appearance = button.observe(\.effectiveAppearance) { [weak self] _, _ in
      MainActor.assumeIsolated { self?.update() }
    }
    // The appearance does not change when the first guess was right, and a full
    // menu bar may never show the item.
    fallback = Task { [weak self] in
      try? await Task.sleep(for: .milliseconds(80))
      if !Task.isCancelled { self?.update() }
    }
  }

  func stop() {
    fallback?.cancel()
    appearance = nil
    if let item { NSStatusBar.system.removeStatusItem(item) }
    item = nil
    scheme = nil
  }

  private func update() {
    let current = item?.button?.effectiveAppearance ?? NSApp.effectiveAppearance
    let dark = current.bestMatch(from: [.vibrantLight, .vibrantDark]) == .vibrantDark
    let next: ColorScheme = dark ? .dark : .light
    if scheme != next { scheme = next }
  }
}

// Until the color is known, the real status item stays visible underneath.
struct MenuBarTint: ViewModifier {
  @Environment(MenuBarAppearance.self) private var menuBar
  @Environment(\.colorScheme) private var panel

  func body(content: Content) -> some View {
    content
      .environment(\.colorScheme, menuBar.scheme ?? panel)
      .opacity(menuBar.scheme == nil ? 0 : 1)
  }
}
