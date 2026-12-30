import Foundation

/// How loud the bot is in live calls, on top of the watch's own volume; 1 is all that the watch gives.
/// The app turns down what it plays, as the system's volume control moved on a watch with watchOS
/// 27.0 while the call stayed as loud.
struct WatchCallVolume: Equatable {
  /// Never silent: the next call would seem broken.
  static let levels = 0.2...1.0
  static let step = 0.05
  private static let key = "callVolume"

  var level: Double { didSet { level = Self.clamped(level) } }

  /// Hearing is not linear, so the lower levels are closer together.
  var gain: Float { Float(level * level) }

  init(level: Double = levels.upperBound) { self.level = Self.clamped(level) }

  init(savedIn defaults: UserDefaults) {
    self.init(level: defaults.object(forKey: Self.key) as? Double ?? Self.levels.upperBound)
  }

  func save(in defaults: UserDefaults) { defaults.set(level, forKey: Self.key) }

  private static func clamped(_ level: Double) -> Double {
    min(max(level, levels.lowerBound), levels.upperBound)
  }
}
