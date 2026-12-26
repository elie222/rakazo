import SwiftUI

struct ReplyBar: View {
  let chat: Conversation
  let send: SendFlight
  @State private var loading: ConversationKey?
  @FocusState private var focused: ConversationKey?

  var body: some View {
    controls
      .onChange(of: chat.focusRequest) { focused = chat.thread?.key }
      .onChange(of: chat.stage) {
        if !chat.stage.subscribed { focused = nil }
      }
  }

  @ViewBuilder private var controls: some View {
    if chat.thread?.canSend != false, chat.error == nil {
      let key = chat.active.key
      let waiting = chat.thread == nil
      let draft = chat.draft(key)
      let busy = chat.stage.subscribed && (waiting || draft.pending)
      let canSend = !waiting && draft.canSubmit
      HStack(spacing: 6) {
        Button {
          chat.open()
        } label: {
          Image(systemName: "arrow.up.right.square").frame(width: 26, height: 30)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(chat.labels.open)
        .help(chat.labels.open)
        TextField(chat.labels.reply, text: waiting ? .constant(draft.input) : chat.binding(key))
          .textFieldStyle(.plain)
          .font(.system(size: 14))
          .anchorPreference(key: BubbleBounds.self, value: .bounds) { .init(field: $0) }
          .focused($focused, equals: key)
          .onSubmit { chat.send(key) }
          .disabled(waiting || draft.pending)
        if draft.trimmed.utf16.count > Draft.limit {
          Text("\(draft.trimmed.utf16.count) / \(Draft.limit)").font(.caption).foregroundStyle(.red)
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
        .accessibilityLabel(waiting ? chat.labels.loading : label)
        .help(draft.error ?? label)
      }
      .opacity(send.editor)
      .id(key)
      .task(id: busy ? key : nil) {
        loading = nil
        guard busy else { return }
        try? await Task.sleep(for: .milliseconds(draft.pending ? 450 : 250))
        if !Task.isCancelled { loading = key }
      }
      .padding(.horizontal, 7)
      .frame(height: MenuFlight.composerHeight)
      .glassEffect(.regular, in: Capsule())
    } else {
      Button(chat.labels.open) { chat.open() }.buttonStyle(.glass)
    }
  }
}
