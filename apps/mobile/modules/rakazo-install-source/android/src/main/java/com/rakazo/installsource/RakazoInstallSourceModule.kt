package com.rakazo.installsource

import android.content.Context
import android.content.pm.PackageInstaller
import android.os.Build
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val PLAY_STORE = "com.android.vending"
private val apkInstallers = setOf(
  "com.android.packageinstaller",
  "com.google.android.packageinstaller",
  "com.android.shell",
)

class RakazoInstallSourceModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("RakazoInstallSource")

    AsyncFunction("getInstallSource") {
      appContext.reactContext?.let(::installSource)
    }
  }
}

private fun installSource(context: Context): String? {
  val packages = context.packageManager
  if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
    @Suppress("DEPRECATION")
    val installer = packages.getInstallerPackageName(context.packageName)
    return when (installer) {
      PLAY_STORE -> "play"
      in apkInstallers -> "apk"
      else -> null
    }
  }

  val source = packages.getInstallSourceInfo(context.packageName)
  val installer = source.installingPackageName ?: source.initiatingPackageName
  if (installer == PLAY_STORE) return "play"
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
    when (source.packageSource) {
      PackageInstaller.PACKAGE_SOURCE_LOCAL_FILE,
      PackageInstaller.PACKAGE_SOURCE_DOWNLOADED_FILE -> return "apk"
      PackageInstaller.PACKAGE_SOURCE_STORE -> return null
    }
  }
  return if (installer in apkInstallers) "apk" else null
}
