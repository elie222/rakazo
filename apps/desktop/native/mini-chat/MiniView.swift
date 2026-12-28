import SwiftUI

struct MiniView: View {
  let chat: Conversation
  let menuBar: MenuBarAppearance
  let menuHeight: CGFloat
  let iconOffset: CGFloat
  let iconCenterY: CGFloat

  var body: some View {
    MiniPanel(
      chat: chat, top: menuHeight + MenuFlight.menuGap,
      origin: CGPoint(x: iconOffset, y: iconCenterY),
      flight: chat.flight
    )
    .environment(menuBar)
  }
}

// Interpolate once, then lay out the sheet, summary and portraits from the
// same frame, including when a gesture reverses an in-flight transition.
private struct MiniPanel: View, Animatable {
  let chat: Conversation
  let top: CGFloat
  let origin: CGPoint
  var flight: MenuFlight

  nonisolated var animatableData: MenuFlight.AnimatableData {
    get { flight.animatableData }
    set { flight.animatableData = newValue }
  }

  var body: some View {
    Color.clear
      .overlay(alignment: .top) {
        let departure = chat.departure
        TimelineView(.animation(paused: departure == nil)) { tick in
          let send =
            departure.map { SendFlight(elapsed: tick.date.timeIntervalSince($0.start)) } ?? .settled
          let flight = flight.releasing(departure, at: send)
          contents(send, flight: flight)
            .modifier(SheetArrival(flight: flight, top: top, iconOffset: origin.x))
            .onChange(of: send.progress == 1 ? departure?.nonce : nil) { _, done in
              if let done, chat.departure?.nonce == done { chat.finishSend() }
            }
        }
        .allowsHitTesting(chat.stage.visible)
      }
      .overlay(alignment: .top) {
        BotStrip(chat: chat, top: top, origin: origin, flight: flight)
      }
      .onChange(of: chat.stage == .hidden && flight.atTray) { _, ready in
        // A fully scrubbed dismissal can render before refresh installs the
        // pending handoff. Finish the stage change before returning the icon.
        if ready { Task { @MainActor in chat.onReturnToTray?() } }
      }
  }

  private func contents(_ send: SendFlight, flight: MenuFlight) -> some View {
    ZStack(alignment: .top) {
      ZStack(alignment: .top) {
        Color.clear
        TranscriptPager(chat: chat, flight: flight, send: send)
          .allowsHitTesting(chat.showsTranscript)
          .accessibilityHidden(!chat.showsTranscript)
        PreviewPager(chat: chat, flight: flight)
          .allowsHitTesting(!chat.showsTranscript)
          .accessibilityHidden(chat.showsTranscript)
      }
      .scrollIndicators(
        chat.stage.isNotification || chat.departure != nil
          || chat.swipe.switchingBots(at: flight.position, selected: chat.index)
          ? .never : .automatic,
        axes: .vertical
      )
      .overlayPreferenceValue(BubbleBounds.self) { bounds in
        TravelingBubble(chat: chat, flight: flight, bounds: bounds)
      }
      let composerHeight = MenuFlight.composerHeight + flight.composerGrowth
      ReplyBar(chat: chat, send: send, height: composerHeight)
        .animation(chat.reduceMotion ? nil : .easeOut(duration: 0.16), value: chat.thread?.key)
        .frame(width: flight.width - 20, height: composerHeight)
        .transformAnchorPreference(key: BubbleBounds.self, value: .bounds) { $0.composer = $1 }
        // Switching bots fades between composers of different heights. Keep their
        // lower edges together.
        .frame(height: MenuFlight.maxHeight, alignment: .bottom)
        .offset(y: flight.composerTop + composerHeight - MenuFlight.maxHeight)
        .opacity(flight.composer)
        .allowsHitTesting(chat.stage.subscribed)
        .disabled(!chat.stage.subscribed)
        .accessibilityHidden(!chat.stage.subscribed)
    }
    .overlayPreferenceValue(BubbleBounds.self) { bounds in
      if let departure = chat.departure {
        SendBubble(flight: send, bounds: bounds, departure: departure, top: flight.bubbleTop)
      }
    }
  }
}
