import AppIntents
import SwiftUI
import UserNotifications
import WidgetKit

// MARK: Configuration

/// Which bots a summary widget shows. None chosen means automatic: who needs you first, then
/// who is working, then the newest.
struct BotsSummaryConfiguration: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Bots"
  static let description = IntentDescription("Choose the bots to show.")

  @Parameter(title: "Bots", description: "Leave empty to show the bots that need you first.")
  var bots: [WidgetBotEntity]?
}

/// The bot a single-bot widget shows. None chosen means the one that needs you most.
struct BotConfiguration: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Bot"
  static let description = IntentDescription("Choose the bot to show.")

  @Parameter(title: "Bot", description: "Leave empty to show the bot that needs you most.")
  var bot: WidgetBotEntity?
}

// MARK: Timeline

struct BotsEntry: TimelineEntry {
  let date: Date
  let snapshot: BotsSnapshot?
  let bots: [BotsSnapshot.Bot]
  /// The bubbles alternate between what a bot is doing and its latest message.
  let showsMessage: Bool
  /// Set to particular bots, so an empty list means they are gone rather than none exist.
  var chosen = false
}

extension BotsSnapshot {
  /// The saved snapshot, showing no more text than the phone's Show Previews allows now: it can
  /// change while the app is closed, and only the stricter of the two holds.
  static func loadForWidget() async -> BotsSnapshot? {
    guard var snapshot = load() else { return nil }
    let live: Previews =
      switch await UNUserNotificationCenter.current().notificationSettings().showPreviewsSetting {
      case .always: .always
      case .whenAuthenticated: .unlocked
      default: .never
      }
    snapshot.previews = min(snapshot.allowed, live)
    return snapshot
  }
}

/// Each widget draws what the app last saved: the app rewrites it and reloads the widgets as bots
/// change, while it is open and when a push wakes it. Entries a little apart cross-fade the
/// summary's bubbles; after a quarter of an hour the widget reads the saved bots again.
private func botsTimeline(
  alternating: Bool, chosen: [WidgetBotEntity]?, count: Int
) async -> Timeline<BotsEntry> {
  let now = Date()
  BotsSnapshot.remember(chosen)
  let snapshot = await BotsSnapshot.loadForWidget()
  let shown = snapshot?.bots(chosen, count: count) ?? []
  let alternates =
    alternating && snapshot?.allowed != .never
    && shown.contains { $0.activity != nil && $0.preview != nil }
  let entries = (0..<(alternates ? 30 : 1)).map { step in
    BotsEntry(
      date: now.addingTimeInterval(Double(step) * 30), snapshot: snapshot, bots: shown,
      showsMessage: step % 2 == 1, chosen: chosen?.isEmpty == false)
  }
  return Timeline(entries: entries, policy: .after(now.addingTimeInterval(15 * 60)))
}

private func botsEntry(chosen: [WidgetBotEntity]?, count: Int, preview: Bool) async -> BotsEntry {
  let snapshot = preview ? BotsSnapshot.sample : await BotsSnapshot.loadForWidget()
  return BotsEntry(
    date: .now, snapshot: snapshot, bots: snapshot?.bots(chosen, count: count) ?? [],
    showsMessage: false, chosen: !preview && chosen?.isEmpty == false)
}

struct BotsSummaryProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> BotsEntry {
    BotsEntry(
      date: .now, snapshot: .sample, bots: BotsSnapshot.sample.bots(nil, count: 5),
      showsMessage: false)
  }

  func snapshot(for configuration: BotsSummaryConfiguration, in context: Context) async -> BotsEntry {
    await botsEntry(chosen: configuration.bots, count: 5, preview: context.isPreview)
  }

  func timeline(for configuration: BotsSummaryConfiguration, in context: Context) async -> Timeline<
    BotsEntry
  > {
    await botsTimeline(alternating: true, chosen: configuration.bots, count: 5)
  }
}

struct BotProvider: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> BotsEntry {
    BotsEntry(
      date: .now, snapshot: .sample, bots: BotsSnapshot.sample.bots(nil, count: 1),
      showsMessage: false)
  }

  func snapshot(for configuration: BotConfiguration, in context: Context) async -> BotsEntry {
    await botsEntry(chosen: configuration.bot.map { [$0] }, count: 1, preview: context.isPreview)
  }

  func timeline(for configuration: BotConfiguration, in context: Context) async -> Timeline<BotsEntry> {
    await botsTimeline(alternating: false, chosen: configuration.bot.map { [$0] }, count: 1)
  }
}

extension BotsSnapshot {
  /// The widget gallery's example; it never holds real bots.
  fileprivate static let sample = BotsSnapshot(
    apiBase: "", userId: "", updatedAt: .now, previews: .always, waiting: 1, paths: nil,
    bots: [
      Bot(
        id: "1", spaceId: "", threadId: nil, name: "Planner", state: .waiting, unread: false,
        activity: nil, preview: "Book the 9 AM train?", updatedAt: .now,
        avatar: Avatar(kind: .plain, color: "#FF9F0A")),
      Bot(
        id: "2", spaceId: "", threadId: nil, name: "Research", state: .working, unread: false,
        activity: nil, preview: "Draft is ready", updatedAt: .now,
        avatar: Avatar(kind: .plain, color: "#30B0C7")),
      Bot(
        id: "3", spaceId: "", threadId: nil, name: "Inbox", state: .idle, unread: true,
        activity: nil, preview: "2 invoices paid today.", updatedAt: .now,
        avatar: Avatar(kind: .plain, color: "#AF52DE")),
    ])
}

// MARK: Widgets

/// Up to three bots with what each is doing (medium), or up to five at a glance (small).
struct BotsSummaryWidget: Widget {
  static let kind = "com.rakazo.widget.bots"

  var body: some WidgetConfiguration {
    AppIntentConfiguration(
      kind: Self.kind, intent: BotsSummaryConfiguration.self, provider: BotsSummaryProvider()
    ) { entry in
      BotsSummaryView(entry: entry).containerBackground(for: .widget) { WidgetBackground() }
    }
    .configurationDisplayName("Bots")
    .description("See what your bots are doing and which need you.")
    .supportedFamilies([.systemSmall, .systemMedium])
  }
}

/// One bot's latest message, on the Home Screen and the Lock Screen.
struct BotWidget: Widget {
  static let kind = "com.rakazo.widget.bot"

  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: Self.kind, intent: BotConfiguration.self, provider: BotProvider()) {
      entry in
      BotView(entry: entry).containerBackground(for: .widget) { WidgetBackground() }
    }
    .configurationDisplayName("Bot")
    .description("See a bot's latest message.")
    .supportedFamilies([.systemSmall, .accessoryCircular, .accessoryRectangular, .accessoryInline])
  }
}

// MARK: Pieces

private struct WidgetBackground: View {
  @Environment(\.widgetFamily) private var family

  var body: some View {
    if family == .accessoryCircular || family == .accessoryRectangular || family == .accessoryInline {
      Color.clear
    } else {
      Color(uiColor: .secondarySystemBackground)
    }
  }
}

/// What a widget says with no bot to draw: signed out, set to bots that are gone (archived,
/// snoozed or deleted), or no bots at all.
private struct NoBots: View {
  @Environment(\.widgetFamily) private var family
  let entry: BotsEntry

  var body: some View {
    if family == .accessoryInline {
      Text(message)
    } else {
      VStack(spacing: 4) {
        Image(systemName: "bubble.left.and.bubble.right.fill").font(.title2).widgetAccentable()
        Text(message).font(.caption.weight(.semibold)).multilineTextAlignment(.center)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }

  private var message: LocalizedStringKey {
    if entry.snapshot == nil { return "Sign in to Rakazo" }
    return entry.chosen ? "Bot unavailable" : "No bots yet"
  }
}

extension BotsSnapshot.Bot {
  /// The bubble's words: the latest message on alternate entries, else what the bot is doing.
  /// A locked phone (`redacted`) shows what the bot is doing first; `isMessage` marks the text it hides.
  func bubble(
    showsMessage: Bool, previews: BotsSnapshot.Previews, redacted: RedactionReasons = []
  ) -> (text: String, isMessage: Bool)? {
    let message = previews == .never ? nil : preview
    if showsMessage, !redacted.contains(.privacy), let message { return (message, true) }
    if let activity { return (activity, false) }
    if let message { return (message, true) }
    return nil
  }

  /// Read as one: "Planner, Needs attention, Book the 9 AM train?". While the phone is locked
  /// (`redacted`), the message is not read.
  func accessibilityLabel(previews: BotsSnapshot.Previews, redacted: RedactionReasons = []) -> String {
    let hidden = previews == .never || redacted.contains(.privacy)
    var parts = [name]
    if let activity { parts.append(activity) }
    if unread == true { parts.append(String(localized: "Unread")) }
    if !hidden, let preview { parts.append(preview) }
    return parts.joined(separator: ", ")
  }
}

/// Amber when the bot needs you (an approval or a question), blue for an unread update.
private struct StatusDot: View {
  let bot: BotsSnapshot.Bot
  let size: CGFloat

  var body: some View {
    if let color {
      Circle().fill(color)
        .frame(width: size, height: size)
        .overlay(Circle().stroke(Color(uiColor: .secondarySystemBackground), lineWidth: 2))
        .widgetAccentable()
    }
  }

  private var color: Color? {
    if bot.state == .waiting { return .orange }
    return bot.unread == true ? .blue : nil
  }
}

/// The avatar on its pale ring of the bot's colour, with the status dot at the ring's edge.
private struct RingedAvatar: View {
  let bot: BotsSnapshot.Bot
  let paths: [String: String]
  let size: CGFloat

  var body: some View {
    ZStack(alignment: .bottomTrailing) {
      Circle().fill(Color(hex: bot.avatar?.color).opacity(0.15))
        .overlay(BotAvatar(avatar: bot.avatar, paths: paths).padding(size * 0.16))
        .frame(width: size, height: size)
      StatusDot(bot: bot, size: size * 0.2).offset(x: -size * 0.04, y: -size * 0.04)
    }
  }
}

/// The rounded bubble over an avatar. A message is hidden while the phone is locked: a Show
/// Previews setting tightened while the app is closed reaches the widgets only at their next timeline.
private struct Bubble: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let text: String
  let isMessage: Bool
  let lines: Int

  var body: some View {
    Text(text)
      .font(.caption2.weight(.medium))
      .lineLimit(lines)
      .multilineTextAlignment(.center)
      .padding(.horizontal, 8).padding(.vertical, 5)
      .background(Color(uiColor: .systemBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .id(text)
      .transition(reduceMotion ? .identity : .opacity)
      .privacySensitive(isMessage)
  }
}

// MARK: Summary

struct BotsSummaryView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.redactionReasons) private var redactions
  let entry: BotsEntry

  var body: some View {
    if let snapshot = entry.snapshot, !entry.bots.isEmpty {
      if family == .systemMedium {
        medium(snapshot)
      } else {
        small(snapshot)
      }
    } else {
      NoBots(entry: entry)
    }
  }

  private func medium(_ snapshot: BotsSnapshot) -> some View {
    HStack(alignment: .bottom, spacing: 8) {
      ForEach(entry.bots.prefix(3)) { bot in
        Link(destination: bot.link ?? URL(string: "rakazo://")!) {
          VStack(spacing: 4) {
            ZStack(alignment: .top) {
              RingedAvatar(bot: bot, paths: snapshot.paths ?? [:], size: 72).padding(.top, 26)
              if let bubble = bot.bubble(
                showsMessage: entry.showsMessage, previews: snapshot.allowed, redacted: redactions)
              {
                Bubble(text: bubble.text, isMessage: bubble.isMessage, lines: 2)
              }
            }
            Text(bot.name).font(.caption).lineLimit(1)
          }
          .frame(maxWidth: .infinity)
          .accessibilityElement(children: .ignore)
          .accessibilityLabel(bot.accessibilityLabel(previews: snapshot.allowed, redacted: redactions))
        }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .dynamicTypeSize(...DynamicTypeSize.large)
  }

  private func small(_ snapshot: BotsSnapshot) -> some View {
    let bots = Array(entry.bots.prefix(5))
    return VStack(spacing: 6) {
      // A loose grid: three across, then the rest centred under them.
      VStack(spacing: 4) {
        HStack(spacing: 4) { ForEach(bots.prefix(3)) { avatar($0, snapshot) } }
        HStack(spacing: 4) { ForEach(bots.dropFirst(3)) { avatar($0, snapshot) } }
      }
      Group {
        if snapshot.waiting > 0 {
          Text("\(snapshot.waiting) waiting").foregroundStyle(.orange)
        } else {
          Text("All caught up").foregroundStyle(.secondary)
        }
      }
      .font(.caption.weight(.semibold)).lineLimit(1).widgetAccentable()
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .dynamicTypeSize(...DynamicTypeSize.large)
    // A small widget opens one chat: the bot that needs you most.
    .widgetURL(bots.first?.link)
  }

  private func avatar(_ bot: BotsSnapshot.Bot, _ snapshot: BotsSnapshot) -> some View {
    RingedAvatar(bot: bot, paths: snapshot.paths ?? [:], size: 40)
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(bot.accessibilityLabel(previews: snapshot.allowed, redacted: redactions))
  }
}

// MARK: Single bot

struct BotView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.redactionReasons) private var redactions
  let entry: BotsEntry

  var body: some View {
    if let snapshot = entry.snapshot, let bot = entry.bots.first {
      Group {
        switch family {
        case .accessoryCircular: circular(bot, snapshot)
        case .accessoryRectangular: rectangular(bot, snapshot)
        case .accessoryInline: inline(bot)
        default: small(bot, snapshot)
        }
      }
      .widgetURL(bot.link)
    } else {
      NoBots(entry: entry)
    }
  }

  private func small(_ bot: BotsSnapshot.Bot, _ snapshot: BotsSnapshot) -> some View {
    ZStack(alignment: .top) {
      // The avatar sits low and large, cropped by the widget's edge.
      RingedAvatar(bot: bot, paths: snapshot.paths ?? [:], size: 120)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .offset(y: 36)
      VStack(spacing: 2) {
        if let bubble = bot.bubble(showsMessage: true, previews: snapshot.allowed, redacted: redactions) {
          Bubble(text: bubble.text, isMessage: bubble.isMessage, lines: 4)
        }
        // When the app last saved, so an old message reads as old.
        Text(bot.updatedAt, style: .relative).font(.caption2).foregroundStyle(.secondary)
          .lineLimit(1)
      }
    }
    .dynamicTypeSize(...DynamicTypeSize.large)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(bot.accessibilityLabel(previews: snapshot.allowed, redacted: redactions))
  }

  private func circular(_ bot: BotsSnapshot.Bot, _ snapshot: BotsSnapshot) -> some View {
    ZStack {
      AccessoryWidgetBackground()
      BotAvatar(avatar: bot.avatar, paths: snapshot.paths ?? [:]).padding(8)
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(bot.accessibilityLabel(previews: .never))
  }

  private func rectangular(_ bot: BotsSnapshot.Bot, _ snapshot: BotsSnapshot) -> some View {
    VStack(alignment: .leading, spacing: 1) {
      HStack(spacing: 4) {
        BotAvatar(avatar: bot.avatar, paths: snapshot.paths ?? [:]).frame(width: 14, height: 14)
        Text(bot.name).font(.headline).lineLimit(1).widgetAccentable()
      }
      // The Lock Screen never animates: it shows the message, or what the bot is doing.
      if let bubble = bot.bubble(showsMessage: true, previews: snapshot.allowed, redacted: redactions) {
        Text(bubble.text).font(.caption).lineLimit(2).privacySensitive(bubble.isMessage)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(bot.accessibilityLabel(previews: snapshot.allowed, redacted: redactions))
  }

  private func inline(_ bot: BotsSnapshot.Bot) -> some View {
    Label(bot.name, systemImage: bot.state == .waiting ? "exclamationmark.bubble.fill" : "bubble.left.fill")
  }
}
