import ExpoModulesCore

public class RakazoTailscaleSubscriber: ExpoAppDelegateSubscriber {
  public func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    MainActor.assumeIsolated { TailscaleController.shared.launch() }
    return true
  }
}

public class RakazoTailscaleModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RakazoTailscale")

    Events("onStatus")

    OnStartObserving {
      TailscaleController.shared.onChange = { status in
        self.sendEvent("onStatus", status)
      }
    }

    OnStopObserving {
      TailscaleController.shared.onChange = nil
    }

    Function("getStatus") {
      TailscaleController.shared.status()
    }

    AsyncFunction("start") { () async throws -> [String: Any] in
      try await TailscaleController.shared.start()
    }

    AsyncFunction("stop") { () async -> [String: Any] in
      await TailscaleController.shared.stop()
    }

    AsyncFunction("setLogUpload") { (on: Bool) async throws -> [String: Any] in
      try await TailscaleController.shared.setLogUpload(on)
    }

    AsyncFunction("signOut") { () async -> [String: Any] in
      await TailscaleController.shared.signOut()
    }
  }
}

/// For the app's own native sessions (calls, App Intents): routes their ts.net connections like
/// the rest of the app. Call it on the configuration before creating the session.
public enum RakazoTailscaleRouting {
  public static func apply(to configuration: URLSessionConfiguration) {
    TailscaleController.shared.applyRouting(to: configuration)
  }
}
