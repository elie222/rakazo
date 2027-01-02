import SwiftUI

struct ReplyBar: View {
  let chat: Conversation
  let send: SendFlight
  let height: CGFloat
  @State private var loading: ConversationKey?
  @State private var overAttach = false
  @FocusState private var focused: ConversationKey?

  var body: some View {
    controls
      .onChange(of: chat.focusRequest) {
        guard focused != chat.active.key else { return }
        focused = chat.active.key
        Task { @MainActor in chat.onFocus?() }
      }
      .onChange(of: chat.stage) {
        guard !chat.stage.subscribed else { return }
        focused = nil
        overAttach = false
      }
  }

  @ViewBuilder private var controls: some View {
    if chat.acceptsReply {
      let key = chat.active.key
      let draft = chat.draft(key)
      let shape = RoundedRectangle(cornerRadius: MenuFlight.composerHeight / 2)
      VStack(alignment: .leading, spacing: 0) {
        if let notice = chat.notice(key) {
          Text(verbatim: notice)
            .font(.caption)
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .truncationMode(.middle)
            .padding(.horizontal, 14)
            .frame(height: MenuFlight.noticeRow, alignment: .bottom)
            .help(notice)
        }
        AttachmentTray(chat: chat, key: key)
        editor(key, draft: draft)
      }
      .id(key)
      .frame(height: height, alignment: .bottom)
      .clipShape(shape)
      .glassEffect(.regular, in: shape)
    } else {
      Button(chat.labels.open) { chat.open() }.buttonStyle(.glass)
    }
  }

  private func editor(_ key: ConversationKey, draft: Draft) -> some View {
    let waiting = chat.thread == nil
    let busy = chat.stage.subscribed && (waiting || draft.pending)
    let canSend = !waiting && draft.canSubmit
    let canAttach = chat.canAttach(key)
    return HStack(alignment: .bottom, spacing: 6) {
      Button {
        // The file list covers the panel, so the pointer may leave unnoticed.
        overAttach = false
        chat.onPickFiles?()
      } label: {
        Image(systemName: "plus")
          .font(.system(size: 15, weight: .medium))
          .frame(width: 30, height: 30)
          // Glass draws this fill at about a third of its strength.
          .background(.primary.opacity(overAttach && canAttach ? 0.3 : 0), in: Circle())
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(!canAttach)
      .onHover { overAttach = $0 }
      .animation(.easeOut(duration: 0.12), value: overAttach)
      .padding(.bottom, 6)
      .accessibilityLabel(chat.labels.attach)
      .help(chat.labels.attach)
      // Typing can start before the conversation loads. Only sending has to wait.
      TextField(chat.labels.reply, text: chat.binding(key), axis: .vertical)
        .lineLimit(1...6)
        .textFieldStyle(.plain)
        .font(.system(size: 14))
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGFloat.self) {
          $0.size.height
        } action: { height in
          // Starting an animation can force a layout. Never resize from inside one.
          Task { @MainActor in chat.measureEditor(height, for: key) }
        }
        .anchorPreference(key: BubbleBounds.self, value: .bounds) { .init(field: $0) }
        .focused($focused, equals: key)
        .onSubmit { chat.send(key) }
        .disabled(draft.pending)
        .padding(.vertical, MenuFlight.editorInset)
      if draft.length > Draft.limit {
        Text("\(draft.length) / \(Draft.limit)").font(.caption).foregroundStyle(.red)
          .frame(height: MenuFlight.composerHeight)
      }
      let label = draft.error == nil ? chat.labels.send : chat.labels.retry
      Button {
        chat.send(key)
      } label: {
        if busy && loading == key {
          ProgressView().controlSize(.small).frame(width: 30, height: 30)
        } else {
          Image(systemName: draft.error == nil ? "arrow.up" : "arrow.clockwise")
            .font(.system(size: 15, weight: .bold))
            .frame(width: 30, height: 30)
            .foregroundStyle(canSend ? Color(nsColor: .textBackgroundColor) : .secondary)
            .background(.primary.opacity(canSend ? 0.96 : 0.09), in: Circle())
        }
      }
      .buttonStyle(.plain)
      .disabled(!canSend)
      .padding(.bottom, 6)
      .accessibilityLabel(waiting ? chat.labels.loading : label)
      .help(draft.error ?? label)
    }
    .opacity(send.editor)
    .task(id: busy ? key : nil) {
      loading = nil
      guard busy else { return }
      try? await Task.sleep(for: .milliseconds(draft.pending ? 450 : 250))
      if !Task.isCancelled { loading = key }
    }
    .padding(.horizontal, 7)
  }
}
