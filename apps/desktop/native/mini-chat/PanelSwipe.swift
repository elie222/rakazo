import SwiftUI

@MainActor @Observable
final class PanelSwipe {
  static let pitch: CGFloat = 73
  private static let stripStride = pitch * 2
  // One conversation advances a full page while the strip moves by one avatar.
  static let pageWidth: CGFloat = 346
  static let travel = Stage.chat.height - Stage.reply.height
  private(set) var position: CGFloat = 0
  private(set) var flight: MenuFlight?
  // Adjacent pages stay mounted and can scroll before their live snapshot arrives.
  @ObservationIgnored private var readingHistory: Set<ConversationKey> = []
  @ObservationIgnored var previewAtTop = true
  @ObservationIgnored var previewAtBottom = true
  private enum Axis { case bots, panel, transcript }
  private var axis: Axis?
  @ObservationIgnored private var start: CGFloat = 0
  @ObservationIgnored private var distance: CGFloat = 0
  @ObservationIgnored private var pending = CGSize.zero
  @ObservationIgnored private var strip = false
  @ObservationIgnored private var firstSlot: CGFloat = 0
  @ObservationIgnored private var lastSlot: CGFloat = 0

  private var target: CGFloat { start - distance / (strip ? Self.stripStride : Self.pageWidth) }
  private var boundedTarget: CGFloat { min(lastSlot, max(firstSlot, target)) }

  func atBottom(_ key: ConversationKey) -> Bool { !readingHistory.contains(key) }

  func setAtBottom(_ bottom: Bool, for key: ConversationKey) {
    if bottom { readingHistory.remove(key) } else { readingHistory.insert(key) }
  }

  // Only the visual position can stretch past an endpoint, by at most half a slot.
  private var dragPosition: CGFloat {
    let excess = target - boundedTarget
    let limit: CGFloat = strip ? 0.32 : 0.19
    return boundedTarget + limit * excess / (limit + abs(excess))
  }

  func settle(at slot: Int) {
    axis = nil
    pending = .zero
    position = CGFloat(slot)
    flight = nil
  }

  // Keep ownership for the entire gesture, including when the transcript
  // reaches its end. Only a fresh upward swipe may then shrink the panel.
  func move(
    _ movement: CGSize, inHeader: Bool, overHistory: Bool, chat: Conversation,
    overPreview: Bool = false
  ) -> Bool {
    var delta = movement
    if axis == nil {
      guard delta != .zero else { return false }
      // A trackpad scroll can arrive before the pointer's hover event.
      if chat.stage != .chat && chat.presentationStage == .chat {
        chat.present(.chat)
      } else if chat.stage == .preview {
        chat.present(.reply)
      }
      let canSwitch = chat.stage.subscribed && chat.bots.count > 1
      if canSwitch {
        pending.width += delta.width
        pending.height += delta.height
        guard max(abs(pending.width), abs(pending.height)) >= 5 else { return true }
        delta = pending
        pending = .zero
      }
      let horizontal = abs(delta.width) > abs(delta.height)
      if horizontal {
        axis = canSwitch ? .bots : .transcript
      } else if overHistory && (!atBottom(chat.active.key) || delta.height > 0) {
        axis = .transcript
      } else if overPreview && (delta.height > 0 ? !previewAtTop : !previewAtBottom) {
        axis = .transcript
      } else {
        axis = .panel
      }
      start = CGFloat(chat.index)
      strip = inHeader && chat.stage == .chat
      firstSlot = strip ? 0 : max(0, start - 1)
      lastSlot = min(CGFloat(chat.bots.count - 1), strip ? .infinity : start + 1)
      distance = 0
    }
    switch axis {
    case .bots:
      distance += delta.width
      if !chat.reduceMotion {
        if chat.stage == .reply {
          withAnimation(.interactiveSpring(response: 0.11, dampingFraction: 0.96)) {
            position = dragPosition
          }
        } else {
          position = dragPosition
        }
      }
    case .panel:
      distance -= delta.height
      let limit = chat.stage == .chat && !chat.skipsPreview ? Self.travel : 0
      let proposed = distance * 1.65
      let lift = min(limit, proposed) + max(0, proposed - limit) * 0.65
      if !chat.reduceMotion {
        flight = MenuFlight(stage: chat.stage, lift: lift, skipPreview: chat.skipsPreview)
      }
    case .transcript, .none: return false
    }
    return true
  }

  var tracking: Bool { axis != nil || pending != .zero }

  func switchingBots(at presentedPosition: CGFloat, selected: Int) -> Bool {
    axis == .bots || presentedPosition != CGFloat(selected)
  }

  func finish(_ chat: Conversation, cancelled: Bool = false) -> Bool {
    let gesture = axis
    axis = nil
    pending = .zero
    guard gesture == .bots || gesture == .panel else { return false }
    if !cancelled {
      if gesture == .bots {
        // A body swipe turns one page. The strip can scrub over several bots.
        let step = boundedTarget - start
        let slot =
          strip
          ? boundedTarget.rounded()
          : start + (abs(step) >= 0.18 ? (step > 0 ? 1 : -1) : 0)
        let bot = chat.bots[Int(slot)]
        if bot.id != chat.active.id {
          chat.present(chat.stage, bot: bot)
          return true
        }
      } else if chat.stage == .chat {
        if distance > 277 || (chat.skipsPreview && distance > 32) {
          chat.dismiss()
          return true
        }
        if distance > 45 {
          chat.present(.reply)
          return true
        }
      } else {
        if distance > 32 {
          chat.dismiss()
          return true
        }
        if distance < -32 {
          chat.present(.chat)
          return true
        }
      }
    }
    withAnimation(chat.motion) { settle(at: chat.index) }
    return true
  }
}
