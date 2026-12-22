package com.rakazo.partialtab

import android.app.Activity
import android.content.ComponentName
import android.net.Uri
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.browser.customtabs.CustomTabsServiceConnection
import androidx.browser.customtabs.CustomTabsSession
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val REQUEST_CODE = 0x7a6b

class RakazoPartialTabModule : Module() {
  private var connection: CustomTabsServiceConnection? = null
  private var session: CustomTabsSession? = null

  override fun definition() = ModuleDefinition {
    Name("RakazoPartialTab")
    Events("onClose")

    // Opens the page as a bottom sheet over the app, so the app stays readable and usable above
    // it. The browser only lets people use the app behind the sheet for a bound session. The tab
    // names its browser so a provider's own app cannot claim the link. Browsers without partial
    // tabs open it full height. Resolves false when no browser can open it.
    AsyncFunction("open") { url: String, promise: Promise ->
      val activity = appContext.currentActivity
      val browser = activity?.let { CustomTabsClient.getPackageName(it, null) }
      if (activity == null || browser == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      session?.let {
        launch(activity, browser, url, it)
        promise.resolve(true)
        return@AsyncFunction
      }
      var pending: (() -> Unit)? = {
        launch(activity, browser, url, session)
        promise.resolve(true)
      }
      val bound = object : CustomTabsServiceConnection() {
        override fun onCustomTabsServiceConnected(name: ComponentName, client: CustomTabsClient) {
          session = client.newSession(null)
          pending?.invoke()
          pending = null
        }

        override fun onServiceDisconnected(name: ComponentName) {
          session = null
        }
      }
      connection?.let { activity.applicationContext.unbindService(it) }
      connection = null
      if (CustomTabsClient.bindCustomTabsService(activity.applicationContext, browser, bound)) {
        connection = bound
      } else {
        pending?.invoke()
        pending = null
      }
    }.runOnQueue(Queues.MAIN)

    OnActivityResult { _, payload ->
      if (payload.requestCode == REQUEST_CODE) sendEvent("onClose")
    }

    OnDestroy {
      connection?.let { appContext.reactContext?.applicationContext?.unbindService(it) }
      connection = null
      session = null
    }
  }

  private fun launch(activity: Activity, browser: String, url: String, session: CustomTabsSession?) {
    val builder = session?.let { CustomTabsIntent.Builder(it) } ?: CustomTabsIntent.Builder()
    val tab = builder
      .setInitialActivityHeightPx(
        activity.resources.displayMetrics.heightPixels / 2,
        CustomTabsIntent.ACTIVITY_HEIGHT_ADJUSTABLE,
      )
      .setBackgroundInteractionEnabled(true)
      .setCloseButtonPosition(CustomTabsIntent.CLOSE_BUTTON_POSITION_END)
      .setToolbarCornerRadiusDp(16)
      .build()
    tab.intent.setPackage(browser)
    tab.intent.data = Uri.parse(url)
    activity.startActivityForResult(tab.intent, REQUEST_CODE)
  }
}
