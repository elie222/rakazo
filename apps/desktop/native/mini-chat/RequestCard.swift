import SwiftUI

/// A question or approval that is answered here.
struct RequestCard: View {
  // Wider than a bubble, and the same in the preview and the chat so commands never rewrap.
  static let width: CGFloat = 284
  let chat: Conversation
  let conversation: ConversationKey
  let request: Request

  private var progress: RequestProgress? { chat.progress(request, in: conversation) }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(verbatim: request.title)
        .font(.system(size: 14, weight: request.outcome == nil ? .semibold : .regular))
        .fixedSize(horizontal: false, vertical: true)
        .textSelection(.enabled)
      if let detail = request.detail {
        RequestDetail(chat: chat, conversation: conversation, request: request, detail: detail)
      }
      if let outcome = request.outcome {
        if !outcome.text.isEmpty { settled(outcome) }
      } else if let options = request.options {
        if request.approval == true {
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { ForEach(options, content: permit) }
            VStack(spacing: 6) { ForEach(options, content: permit) }
          }
        } else {
          VStack(spacing: 6) { ForEach(options, content: choice) }
          if request.multiple == true { submit }
        }
        if let error = progress?.error {
          Text(verbatim: error).font(.callout).foregroundStyle(.red)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
    .padding(12)
    .frame(width: request.outcome == nil ? Self.width : nil, alignment: .leading)
    .background { RoundedRectangle(cornerRadius: 18, style: .continuous).fill(IncomingFill()) }
    .accessibilityElement(children: .contain)
  }

  private func permit(_ option: Request.Option) -> some View {
    let allowed = chat.allows(option, of: request, in: conversation)
    let unread = progress?.sending == nil && !allowed
    return Button {
      chat.answer(request, in: conversation, with: [option.id])
    } label: {
      Text(verbatim: option.label).lineLimit(1).fixedSize()
    }
    .buttonStyle(
      RequestButton(
        prominent: !option.refuses, busy: progress?.sending?.contains(option.id) == true)
    )
    .disabled(!allowed)
    .help(unread ? chat.labels.more : option.label)
  }

  private func choice(_ option: Request.Option) -> some View {
    let several = request.multiple == true
    let picked = progress?.picks.contains(option.id) == true
    return Button {
      if several {
        chat.pick(option, of: request, in: conversation)
      } else {
        chat.answer(request, in: conversation, with: [option.id])
      }
    } label: {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        if several {
          Image(systemName: picked ? "checkmark.square.fill" : "square")
            .foregroundStyle(picked ? .primary : .secondary)
        }
        Text(verbatim: option.label)
          .multilineTextAlignment(.leading)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
      }
    }
    .buttonStyle(
      RequestButton(row: true, busy: !several && progress?.sending?.contains(option.id) == true)
    )
    .disabled(!chat.allows(option, of: request, in: conversation))
    .accessibilityAddTraits(picked ? .isSelected : [])
  }

  private var submit: some View {
    Button(chat.labels.send) {
      chat.answer(request, in: conversation, with: progress?.picks ?? [])
    }
    .buttonStyle(RequestButton(prominent: true, busy: progress?.sending != nil))
    .disabled(progress?.picks.isEmpty != false || progress?.sending != nil)
  }

  private func settled(_ outcome: Request.Outcome) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) {
      Image(systemName: outcome.accepted ? "checkmark" : "xmark").fontWeight(.semibold)
        .accessibilityHidden(true)
      Text(verbatim: outcome.text).fixedSize(horizontal: false, vertical: true)
    }
    .font(.callout)
    .foregroundStyle(.secondary)
  }
}

/// What the bot wants to do. Approving waits until all of it is on screen.
private struct RequestDetail: View {
  private static let lines = 8
  let chat: Conversation
  let conversation: ConversationKey
  let request: Request
  let detail: String
  @State private var shown: CGFloat = 0
  @State private var full: CGFloat = 0

  private struct Report: Equatable {
    let complete: Bool
    let seen: Date?
  }

  var body: some View {
    let progress = chat.progress(request, in: conversation)
    let open = progress?.detailOpen == true || request.outcome != nil
    let complete = full > 0 && shown >= full - 0.5
    VStack(alignment: .leading, spacing: 6) {
      words
        .lineLimit(open ? nil : Self.lines)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { shown = $0 }
        .background(alignment: .top) {
          words
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { full = $0 }
            .hidden()
        }
        .textSelection(.enabled)
      if !open && full > 0 && !complete {
        Button(chat.labels.more) {
          chat.changeRequest(request, in: conversation) { $0.detailOpen = true }
        }
        .buttonStyle(.plain)
        .font(.system(size: 12, weight: .semibold))
      }
    }
    .padding(.vertical, 7).padding(.horizontal, 9)
    .background(.primary.opacity(0.07), in: RoundedRectangle(cornerRadius: 8))
    .onChange(of: Report(complete: complete, seen: progress?.seen), initial: true) { _, report in
      chat.changeRequest(request, in: conversation) { $0.detailShown = report.complete }
    }
  }

  private var words: some View {
    Text(verbatim: detail)
      .font(request.code == true ? .system(size: 12, design: .monospaced) : .system(size: 13))
  }
}

private struct RequestButton: ButtonStyle {
  var prominent = false
  var row = false
  var busy = false
  @Environment(\.isEnabled) private var enabled
  @Environment(\.colorScheme) private var scheme

  func makeBody(configuration: Configuration) -> some View {
    let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
    configuration.label
      .font(.system(size: 13, weight: row ? .regular : .semibold))
      .padding(.horizontal, 12).padding(.vertical, row ? 8 : 7)
      .frame(maxWidth: .infinity)
      .opacity(busy && !row ? 0 : 1)
      .overlay(alignment: row ? .trailing : .center) {
        if busy {
          ProgressView().controlSize(.small).padding(.trailing, row ? 10 : 0)
            .environment(\.colorScheme, prominent == (scheme == .dark) ? .light : .dark)
        }
      }
      .foregroundStyle(prominent ? Color(nsColor: .textBackgroundColor) : .primary)
      .background(prominent ? MessageBubble.fill : Color.primary.opacity(0.09), in: shape)
      .contentShape(shape)
      .opacity(!enabled && !busy ? 0.4 : configuration.isPressed ? 0.7 : 1)
  }
}
