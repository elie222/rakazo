import SwiftUI

/// A bot's Markdown, laid out for the width of a bubble. Like the other apps, it keeps single line
/// breaks and leaves out HTML and remote pictures.
struct MarkdownText: View {
  let source: String

  var body: some View {
    let blocks = MarkdownBlock.blocks(in: source)
    VStack(alignment: .leading, spacing: 0) {
      ForEach(blocks.indices, id: \.self) { index in
        row(blocks[index]).padding(.top, blocks[index].gap)
      }
    }
  }

  // Most blocks are plain paragraphs. Every layer here is laid out on each frame of an animation.
  @ViewBuilder private func row(_ block: MarkdownBlock) -> some View {
    if block.quoted {
      item(block).padding(.leading, block.indent)
        .overlay(alignment: .leading) { Capsule().fill(.tertiary).frame(width: 3) }
    } else {
      item(block)
    }
  }

  @ViewBuilder private func item(_ block: MarkdownBlock) -> some View {
    if block.markerWidth > 0 {
      HStack(alignment: .firstTextBaseline, spacing: MarkdownBlock.markerSpacing) {
        (block.marker ?? Text(verbatim: ""))
          .foregroundStyle(.secondary)
          .frame(minWidth: block.markerWidth, alignment: .trailing)
        content(block)
      }
      .padding(.leading, block.quoted ? 0 : block.indent)
    } else {
      content(block)
    }
  }

  @ViewBuilder private func content(_ block: MarkdownBlock) -> some View {
    switch block.content {
    case .text(let text):
      Text(text).foregroundStyle(block.quoted ? .secondary : .primary)
    case .heading(let text):
      Text(text).accessibilityAddTraits(.isHeader)
    case .code(let code):
      // Lines wrap: a sideways swipe over the chat already switches bots.
      Text(verbatim: code)
        .font(.system(size: 12, design: .monospaced))
        .padding(.vertical, 7).padding(.horizontal, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 8))
    case .table(let columns, let rows):
      Grid(alignment: .topLeading, horizontalSpacing: 12, verticalSpacing: 6) {
        ForEach(rows.indices, id: \.self) { row in
          GridRow {
            ForEach(columns.indices, id: \.self) { column in
              Text(rows[row][column]).gridColumnAlignment(columns[column])
            }
          }
          if row == 0 { Divider() }
        }
      }
    case .rule:
      Rectangle().fill(.separator).frame(height: 1)
    }
  }
}

struct MarkdownBlock {
  enum Content {
    case text(AttributedString)
    case heading(AttributedString)
    case code(String)
    case table([HorizontalAlignment], [[AttributedString]])
    case rule
  }

  static let markerSpacing: CGFloat = 5

  var content = Content.rule
  var marker: Text?
  var markerWidth: CGFloat = 0
  var indent: CGFloat = 0
  var quoted = false
  var gap: CGFloat = 0

  private final class Blocks {
    let value: [MarkdownBlock]
    init(_ value: [MarkdownBlock]) { self.value = value }
  }

  // An animation redraws every bubble on each frame, so parse a text only once.
  @MainActor private static let cache = {
    let cache = NSCache<NSString, Blocks>()
    cache.totalCostLimit = 2_000_000
    return cache
  }()

  @MainActor static func blocks(in source: String) -> [MarkdownBlock] {
    if let known = cache.object(forKey: source as NSString) { return known.value }
    let value = parse(source)
    cache.setObject(Blocks(value), forKey: source as NSString, cost: source.utf8.count)
    return value
  }

  static func parse(_ source: String) -> [MarkdownBlock] {
    let plain = [MarkdownBlock(content: .text(AttributedString(source)))]
    // Reading a text this long would hold up the panel.
    if source.utf8.count > 50_000 { return plain }
    // Markdown only ends **a label：**at a space or before punctuation, which Chinese and
    // Japanese do not write there. An invisible joiner inside the marks lets them close.
    let joined = source.replacing(/\*\*(\S|\S[^*\n]*\S)\*\*/) { "**\u{2060}\($0.1)\u{2060}**" }
    guard
      let parsed = try? AttributedString(
        markdown: joined, options: .init(interpretedSyntax: .full))
    else { return plain }
    var parser = Parser()
    for (intent, range) in parsed.runs[\.presentationIntent] {
      // Only a block of HTML has no intent.
      if let intent { parser.add(parsed[range], in: intent.components) }
    }
    parser.stackWideTables()
    return parser.blocks.isEmpty ? plain : parser.blocks
  }

  private struct Parser {
    var blocks: [MarkdownBlock] = []
    private var items = Set<Int>()
    private var table = 0
    private var row = 0

    mutating func add(
      _ source: AttributedSubstring, in components: [PresentationIntent.IntentType]
    ) {
      var block = MarkdownBlock()
      var ordered = false
      // The components run from the text outwards.
      for component in components.reversed() {
        switch component.kind {
        case .blockQuote where !block.quoted:
          block.quoted = true
          block.indent += 11
        case .orderedList, .unorderedList:
          if block.markerWidth > 0 { block.indent += block.markerWidth + markerSpacing }
          ordered = component.kind == .orderedList
          block.markerWidth = ordered ? 20 : 10
        case .listItem(let ordinal):
          let first = items.insert(component.identity).inserted
          block.marker =
            first ? Text(verbatim: ordered ? "\(ordinal)." : "•").monospacedDigit() : nil
        default: break
        }
      }
      block.indent = min(block.indent, 80)

      switch components[0].kind {
      case .header(let level):
        block.content = .heading(inline(source, size: max(15, 20 - 2 * CGFloat(level)), bold: true))
      case .codeBlock:
        let code = String(source.characters).trimmingCharacters(in: .newlines)
        if code.isEmpty { return }
        block.content = .code(code)
      case .thematicBreak: break
      case .tableCell(let column):
        addCell(source, column: column, in: components, of: block)
        return
      default:
        var text = inline(source, size: 14)
        if block.marker != nil {
          let box = String(text.characters.prefix(4)).lowercased()
          if box == "[ ] " || box == "[x] " {
            text.characters.removeFirst(4)
            block.marker = Text(Image(systemName: box == "[ ] " ? "square" : "checkmark.square"))
          }
        }
        // Paragraphs share one text, so a selection can run across them.
        if block.marker == nil, let last = blocks.last, case .text(let previous) = last.content,
          last.quoted == block.quoted, last.indent == block.indent,
          last.markerWidth == block.markerWidth
        {
          blocks[blocks.count - 1].content = .text(previous + Self.paragraphBreak + text)
          return
        }
        block.content = .text(text)
      }
      append(block)
    }

    private mutating func append(_ block: MarkdownBlock) {
      var block = block
      if let last = blocks.last {
        if case .heading = block.content {
          block.gap = 12
        } else if case .heading = last.content {
          block.gap = 5
        } else {
          block.gap = block.marker != nil && last.markerWidth > 0 ? 4 : 8
        }
      }
      blocks.append(block)
    }

    // An empty cell leaves no text behind, so place the others by their column.
    private mutating func addCell(
      _ source: AttributedSubstring, column: Int, in components: [PresentationIntent.IntentType],
      of block: MarkdownBlock
    ) {
      guard components.count > 2, case .table(let columns) = components[2].kind else { return }
      var alignments = columns.map { column -> HorizontalAlignment in
        switch column.alignment {
        case .center: .center
        case .right: .trailing
        default: .leading
        }
      }
      var rows: [[AttributedString]] = []
      if table == components[2].identity, case .table(let known, let filled)? = blocks.last?.content {
        (alignments, rows) = (known, filled)
      } else {
        append(block)
      }
      if row != components[1].identity {
        rows.append(Array(repeating: AttributedString(), count: columns.count))
      }
      (table, row) = (components[2].identity, components[1].identity)
      rows[rows.count - 1][column] = inline(source, size: 13, bold: rows.count == 1)
      blocks[blocks.count - 1].content = .table(alignments, rows)
    }

    /// Four columns do not fit a bubble. List what each row says under the column names instead.
    mutating func stackWideTables() {
      for index in blocks.indices {
        guard case .table(let columns, let rows) = blocks[index].content, columns.count > 3
        else { continue }
        var text = AttributedString()
        for row in rows.count > 1 ? rows[1...] : rows[...] {
          var separator = Self.paragraphBreak
          for (name, value) in zip(rows[0], row) where !value.characters.isEmpty {
            if !text.characters.isEmpty { text += separator }
            separator = AttributedString("\n")
            let named = rows.count > 1 && !name.characters.isEmpty
            text += named ? name + AttributedString(": ") + value : value
          }
        }
        blocks[index].content = .text(text)
      }
    }

    /// Half a line between paragraphs of one text.
    private static let paragraphBreak = {
      var text = AttributedString("\n\n")
      text.font = .system(size: 4)
      return text
    }()

    private func inline(_ source: AttributedSubstring, size: CGFloat, bold: Bool = false)
      -> AttributedString
    {
      var text = AttributedString()
      for run in source.runs {
        let intent = run.inlinePresentationIntent ?? []
        var characters = String(source[run.range].characters)
        if intent.contains(.inlineHTML) {
          // Tags side by side arrive as one run.
          guard characters.lowercased().contains("<br") else { continue }
          characters = "\n"
        } else if intent.contains(.softBreak) {
          characters = "\n"
        }
        // A picture is not loaded. Its description links to it.
        var link = run.link ?? run.imageURL
        if !["http", "https"].contains(link?.scheme?.lowercased()) { link = nil }
        // The joiner in bold text also ends up in the address of a bare link.
        link = link.flatMap { URL(string: $0.absoluteString.replacing("%E2%81%A0", with: "")) }
        if characters == "\u{FFFC}" { characters = link?.host() ?? "" }
        var piece = AttributedString(characters.replacing("\u{2060}", with: ""))
        let strong = bold || intent.contains(.stronglyEmphasized)
        let code = intent.contains(.code)
        let italic = intent.contains(.emphasized)
        if strong || code || italic || size != 14 {
          let font = Font.system(
            size: code ? size - 1 : size, weight: strong ? .semibold : .regular,
            design: code ? .monospaced : .default)
          piece.font = italic ? font.italic() : font
        }
        if intent.contains(.strikethrough) { piece.strikethroughStyle = .single }
        if let link {
          piece.link = link
          piece.underlineStyle = .single
          piece.foregroundColor = .primary
        }
        text += piece
      }
      return text
    }
  }
}

/// The text of a bubble. Only bots write Markdown; what people typed stays as it is.
struct MessageText: View {
  let text: String
  let markdown: Bool

  var body: some View {
    if markdown { MarkdownText(source: text) } else { Text(verbatim: text) }
  }
}
