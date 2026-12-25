import ExpoModulesCore
import ObjectiveC
import UIKit

/// Keeps native stack back-swipe gestures (including iOS 26+ full-screen interactive content pop)
/// from claiming touches that start on a chat message bubble, so swiping a bubble to reply or
/// peek its timestamp never starts a back transition while empty chat space keeps back-swipe.
public final class RakazoBubbleBackGuardSubscriber: ExpoAppDelegateSubscriber {
  private static let nativeIdSelector = NSSelectorFromString("nativeId")
  private static let bubbleNativeId = "rakazo-chat-bubble"

  @MainActor
  public func subscriberDidRegister() {
    _ = Self.installGuard
  }

  @MainActor
  private static let installGuard: Void = {
    guard let stackClass = NSClassFromString("RNSScreenStackView") else { return }
    let selector = NSSelectorFromString("gestureRecognizer:shouldReceiveTouch:")
    guard let method = class_getInstanceMethod(stackClass, selector) else { return }

    typealias ShouldReceiveTouch = @convention(c) (
      AnyObject, Selector, UIGestureRecognizer, UITouch
    ) -> Bool
    let original = unsafeBitCast(method_getImplementation(method), to: ShouldReceiveTouch.self)

    let wrapped: @convention(block) (AnyObject, UIGestureRecognizer, UITouch) -> Bool = {
      stackView, gestureRecognizer, touch in
      if let touchedView = touch.view,
        RakazoBubbleBackGuardSubscriber.isInsideChatBubble(touchedView, stopAt: stackView as? UIView)
      {
        return false
      }
      return original(stackView, selector, gestureRecognizer, touch)
    }

    class_replaceMethod(
      stackClass, selector, imp_implementationWithBlock(wrapped), method_getTypeEncoding(method))
  }()

  @MainActor
  private static func isInsideChatBubble(_ view: UIView, stopAt boundary: UIView?) -> Bool {
    var current: UIView? = view
    while let candidate = current, candidate !== boundary {
      if candidate.responds(to: nativeIdSelector),
        let id = candidate.perform(nativeIdSelector)?.takeUnretainedValue() as? String,
        id == bubbleNativeId
      {
        return true
      }
      current = candidate.superview
    }
    return false
  }
}
