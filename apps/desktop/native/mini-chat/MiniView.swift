import SwiftUI

struct MiniView: View {
  let chat: Conversation
  let menuHeight: CGFloat
  let iconOffset: CGFloat
  let iconCenterY: CGFloat
  @State private var mounted = false

  var body: some View {
    MiniPanel(
      chat: chat, top: menuHeight + MenuFlight.menuGap,
      origin: CGPoint(x: iconOffset, y: iconCenterY),
      flight: mounted ? chat.flight : MenuFlight(), position: chat.swipe.position
    )
    .onAppear {
      // The first toggle can arrive before the hosting view has drawn.
      withAnimation(chat.reduceMotion ? nil : MenuFlight.openMotion) { mounted = true }
    }
  }
}

// Interpolate once, then lay out the sheet, summary and portraits from the
// same frame, including when a gesture reverses an in-flight transition.
private struct MiniPanel: View, Animatable {
  let chat: Conversation
  let top: CGFloat
  let origin: CGPoint
  var flight: MenuFlight
  var position: CGFloat
  @State private var loading: ConversationKey?
  @FocusState private var focused: ConversationKey?

  typealias Pair = AnimatablePair<CGFloat, CGFloat>
  nonisolated var animatableData: AnimatablePair<AnimatablePair<Pair, Pair>, CGFloat> {
    get {
      .init(
        .init(.init(flight.visible, flight.expanded), .init(flight.composing, flight.extraHeight)),
        position)
    }
    set {
      position = newValue.second
      flight.visible = newValue.first.first.first
      flight.expanded = newValue.first.first.second
      flight.composing = newValue.first.second.first
      flight.extraHeight = newValue.first.second.second
    }
  }

  private var expanded: Bool { chat.presentationStage == .chat }

  var body: some View {
    Color.clear
      .overlay(alignment: .top) {
        let departure = chat.departure
        TimelineView(.animation(paused: departure == nil)) { tick in
          let send = SendFlight(start: departure?.start, now: tick.date)
          contents(send)
            .onChange(of: send.progress == 1 ? departure?.nonce : nil) { _, done in
              if let done, chat.departure?.nonce == done { chat.finishSend() }
            }
        }
        .modifier(SheetArrival(flight: flight, top: top, iconOffset: origin.x))
        .allowsHitTesting(chat.stage != .hidden)
      }
      .overlay(alignment: .top) {
        BotStrip(chat: chat, top: top, origin: origin, flight: flight, previewPosition: position)
      }
      .onChange(of: chat.focusRequest) { focused = chat.thread?.key }
      .onChange(of: chat.stage) {
        if !chat.stage.subscribed { focused = nil }
      }
      .onChange(of: chat.stage == .hidden && flight.atTray) { _, ready in
        // A fully scrubbed dismissal can render before refresh installs the
        // pending handoff. Finish the stage change before returning the icon.
        if ready { Task { @MainActor in chat.onReturnToTray?() } }
      }
  }

  private func contents(_ send: SendFlight) -> some View {
    ZStack(alignment: .top) {
      ZStack(alignment: .top) {
        Color.clear
        TranscriptPager(
          chat: chat, movingBubble: flight.movingBubble,
          height: flight.chatHeight, presentedPosition: position, send: send
        )
        .frame(height: flight.height, alignment: .bottom)
        .clipped()
        .mask {
          VStack(spacing: 0) {
            LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
              .frame(height: MenuFlight.chatHeader)
            Color.black
            LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom)
              .frame(height: 20)
            Color.clear.frame(height: MenuFlight.padding)
          }
        }
        .overlay(alignment: .top) {
          // Keep the glass rim outside the fade so it doesn't draw a bar.
          let height = MenuFlight.chatHeader + 14
          let margin: CGFloat = 32
          Color.clear
            .frame(width: flight.width + 2 * margin, height: height + 2 * margin)
            .glassEffect(.regular, in: Rectangle())
            .frame(width: flight.width, height: height)
            .mask {
              LinearGradient(
                stops: [.init(color: .black, location: 0.74), .init(color: .clear, location: 1)],
                startPoint: .top, endPoint: .bottom)
            }
            .allowsHitTesting(false)
        }
        .opacity(flight.messages)
        .allowsHitTesting(expanded)
        .accessibilityHidden(!expanded)
        PreviewPager(chat: chat, flight: flight, position: position)
          .allowsHitTesting(!expanded)
          .accessibilityHidden(expanded)
      }
      .scrollIndicators(
        chat.stage == .preview || chat.departure != nil
          || chat.swipe.switchingBots(at: position, selected: chat.index)
          ? .never : .automatic,
        axes: .vertical
      )
      .overlayPreferenceValue(BubbleBounds.self) { bounds in
        TravelingBubble(chat: chat, flight: flight, bounds: bounds)
      }
      composer(send)
        .animation(chat.reduceMotion ? nil : .easeOut(duration: 0.16), value: chat.thread?.key)
        .frame(width: flight.width - 20, height: MenuFlight.composerHeight)
        .transformAnchorPreference(key: BubbleBounds.self, value: .bounds) { $0.composer = $1 }
        .offset(y: flight.composerTop)
        .opacity(flight.composer)
        .allowsHitTesting(chat.stage.subscribed)
        .disabled(!chat.stage.subscribed)
        .accessibilityHidden(!chat.stage.subscribed)
    }
    .overlayPreferenceValue(BubbleBounds.self) { bounds in
      if let text = chat.departure?.text {
        SendBubble(flight: send, bounds: bounds, text: text, top: flight.bubbleTop)
      }
    }
  }

  @ViewBuilder private func composer(_ send: SendFlight) -> some View {
    if chat.thread?.canSend != false, chat.error == nil {
      let key = chat.active.key
      let waiting = chat.thread == nil
      let draft = chat.stage == .preview ? Draft() : chat.draft(key)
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
          if (waiting || draft.pending) && loading == key {
            ProgressView().controlSize(.small).frame(width: 30, height: 30)
          } else {
            Image(systemName: draft.error == nil ? "arrow.up" : "arrow.clockwise")
              .font(.system(size: 15, weight: .bold))
              .frame(width: 30, height: 30)
              .foregroundStyle(draft.canSubmit ? Color(nsColor: .textBackgroundColor) : .secondary)
              .background(.primary.opacity(draft.canSubmit ? 0.96 : 0.09), in: Circle())
          }
        }
        .buttonStyle(.plain)
        .disabled(waiting || !draft.canSubmit)
        .accessibilityLabel(waiting ? chat.labels.loading : label)
        .help(draft.error ?? label)
      }
      .opacity(send.editor)
      .id(key)
      .task(id: (waiting || draft.pending) && chat.stage.subscribed ? key : nil) {
        loading = nil
        guard waiting || draft.pending, chat.stage.subscribed else { return }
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
