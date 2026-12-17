import AppIntents
import SwiftUI
import WidgetKit

struct PageWidget: Widget {
  var body: some WidgetConfiguration {
    AppIntentConfiguration(kind: PageWidgetStore.kind, intent: ChoosePage.self, provider: PageTimeline()) {
      PageWidgetView(entry: $0).containerBackground(.background, for: .widget)
    }
    .configurationDisplayName("Page")
    .description("Show a dashboard or list made in chat.")
    .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
  }
}

struct ChoosePage: WidgetConfigurationIntent {
  static let title: LocalizedStringResource = "Page"
  @Parameter(title: "Page") var page: WidgetPage?
}

struct WidgetPage: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Page"
  static let defaultQuery = WidgetPages()
  let id: String
  let title: String
  var displayRepresentation: DisplayRepresentation { DisplayRepresentation(title: "\(title)") }
}

struct WidgetPages: EntityQuery {
  func suggestedEntities() async throws -> [WidgetPage] {
    PageWidgetStore.all().compactMap { page in
      page.reading.map { WidgetPage(id: page.pageId, title: $0.title) }
    }
  }

  func entities(for identifiers: [String]) async throws -> [WidgetPage] {
    let pages = try await suggestedEntities()
    return identifiers.map { id in
      pages.first { $0.id == id } ?? WidgetPage(id: id, title: "Unavailable page")
    }
  }
}

struct PageEntry: TimelineEntry {
  let date = Date()
  let pageId: String?
  let reading: PageReading?

  var link: URL? {
    guard let pageId else { return nil }
    var url = URLComponents()
    url.scheme = "rakazo"
    url.host = "page"
    url.queryItems = [URLQueryItem(name: "pageId", value: pageId)]
    return url.url
  }
}

struct PageTimeline: AppIntentTimelineProvider {
  func placeholder(in context: Context) -> PageEntry {
    PageEntry(pageId: nil, reading: PageReading(title: "Demos", layout: "metrics", items: [
      .init(label: "This month", value: "43"), .init(label: "Today", value: "4"),
      .init(label: "This week", value: "12")
    ], asOf: ""))
  }

  func snapshot(for configuration: ChoosePage, in context: Context) async -> PageEntry {
    if context.isPreview { return placeholder(in: context) }
    let id = configuration.page?.id
    return PageEntry(pageId: id, reading: PageWidgetStore.all().first { $0.pageId == id }?.reading)
  }

  func timeline(for configuration: ChoosePage, in context: Context) async -> Timeline<PageEntry> {
    let id = configuration.page?.id
    let next = Date.now.addingTimeInterval(1800)
    guard let page = PageWidgetStore.all().first(where: { $0.pageId == id }) else {
      // A configured page can be temporarily unreadable while the phone is locked.
      return Timeline(entries: [PageEntry(pageId: id, reading: nil)], policy: id == nil ? .never : .after(next))
    }
    // Never resurrect an installation snapshot after access was revoked.
    let reading = try? await page.refresh()
    let active = PageWidgetStore.all().contains { $0.appId == page.appId }
    let entry = PageEntry(pageId: id, reading: active ? reading : nil)
    return Timeline(entries: [entry], policy: .after(next))
  }
}

struct PageWidgetView: View {
  @Environment(\.widgetFamily) private var family
  let entry: PageEntry

  var body: some View {
    PageWidgetContent(entry: entry, family: family)
  }
}

struct PageWidgetContent: View {
  let entry: PageEntry
  let family: WidgetFamily

  var body: some View {
    Group {
      if let reading = entry.reading {
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text(reading.title).font(.headline).layoutPriority(1)
            Spacer(minLength: 4)
            if family != .systemSmall,
               let date = try? Date(reading.asOf, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)) {
              Text(date, style: .relative).font(.caption2).foregroundStyle(.secondary)
                .multilineTextAlignment(.trailing)
            }
          }
          if reading.layout == "list" {
            ForEach(reading.items.prefix(family == .systemLarge ? 6 : 3).indices, id: \.self) { i in
              HStack(spacing: 6) {
                Text(reading.items[i].label).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Text(reading.items[i].value).fontWeight(.semibold)
              }
              .font(.subheadline).frame(maxHeight: .infinity)
            }
          } else {
            let columns = family == .systemSmall ? 1 : family == .systemMedium ? 3 : 2
            let limit = family == .systemSmall ? 2 : family == .systemMedium ? 3 : 6
            let items = reading.items.prefix(limit)
            ForEach(0..<((items.count + columns - 1) / columns), id: \.self) { row in
              HStack(spacing: 8) {
                ForEach(items.dropFirst(row * columns).prefix(columns).indices, id: \.self) { i in
                  VStack(alignment: .leading, spacing: 1) {
                    Text(items[i].value).font(family == .systemSmall ? .title2 : .largeTitle)
                      .fontWeight(.semibold).monospacedDigit()
                    Text(items[i].label).font(.caption).foregroundStyle(.secondary)
                  }
                  .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                }
              }
            }
          }
        }
        .lineLimit(1).minimumScaleFactor(0.7).privacySensitive()
      } else {
        Text(entry.pageId == nil ? "Edit the widget to choose a page" : "Open Rakazo to update this widget")
          .font(.subheadline).multilineTextAlignment(.center)
      }
    }.widgetURL(entry.link)
  }
}
