package com.rakazo.tailscale

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** Built-in Tailscale is iOS only; Android reports it as unsupported and the app hides it. */
class RakazoTailscaleModule : Module() {
  private val unsupported = mapOf("state" to "unsupported")

  override fun definition() = ModuleDefinition {
    Name("RakazoTailscale")

    Events("onStatus")

    Function("getStatus") { unsupported }

    AsyncFunction("start") { unsupported }

    AsyncFunction("stop") { unsupported }

    AsyncFunction("setLogUpload") { _: Boolean -> unsupported }

    AsyncFunction("signOut") { unsupported }
  }
}
