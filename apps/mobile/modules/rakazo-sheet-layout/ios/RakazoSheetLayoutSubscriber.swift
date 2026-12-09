import ExpoModulesCore
import ObjectiveC
import UIKit

public final class RakazoSheetLayoutSubscriber: ExpoAppDelegateSubscriber {
  @MainActor
  public func subscriberDidRegister() {
    if #available(iOS 27.1, *) {
      Self.configureReactNativeSheets()
    }
  }

  @available(iOS 27.1, *)
  @MainActor
  private static func configureReactNativeSheets() {
    // Keep sheet modals and nested stacks inside them on horizontal bars on the
    // iPhone Duo outer display. Only add the method when a class has no override
    // of its own, so upstream support takes precedence automatically.
    let selector = #selector(getter: UIViewController.preferredVerticalBarBehavior)
    let sheetControllers = [
      "RCTFabricModalHostViewController",
      "RNSScreen",
      "RNSNavigationController",
    ]

    for className in sheetControllers {
      guard let controller = NSClassFromString(className) as? UIViewController.Type,
        let method = class_getInstanceMethod(controller, selector) else { continue }

      let preference: @convention(block) (UIViewController) -> Int = { modal in
        Self.isPresentedInSheet(modal)
          ? UIVerticalBarBehavior.disabled.rawValue
          : UIVerticalBarBehavior.automatic.rawValue
      }
      let implementation = imp_implementationWithBlock(preference)
      if !class_addMethod(controller, selector, implementation, method_getTypeEncoding(method)) {
        imp_removeBlock(implementation)
      }
    }
  }

  @available(iOS 27.1, *)
  @MainActor
  private static func isPresentedInSheet(_ controller: UIViewController) -> Bool {
    var current: UIViewController? = controller
    while let candidate = current {
      switch candidate.modalPresentationStyle {
      case .pageSheet, .formSheet:
        return true
      case .automatic:
        if candidate.presentingViewController != nil,
          candidate.presentationController is UISheetPresentationController
        {
          return true
        }
      default:
        break
      }
      current = candidate.parent
    }
    return false
  }
}
