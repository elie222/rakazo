package com.rakazo.appusage

import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

private const val LOOKBACK_DAYS = 3L
private const val MIN_USAGE_READER_SDK = Build.VERSION_CODES.O

class RakazoAppUsageModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("RakazoAppUsage")

    // Describe the reader without checking permission or opening any usage events.
    Function("usageVersion") {
      if (Build.VERSION.SDK_INT < MIN_USAGE_READER_SDK) return@Function null
      val service = try {
        appContext.reactContext?.getSystemService(UsageStatsManager::class.java)
      } catch (_: SecurityException) {
        null
      }
      if (service == null) null else 1
    }

    Function("hasUsageAccess") { hasUsageAccess() }

    Function("openUsageAccessSettings") {
      val context = appContext.reactContext ?: return@Function false
      val intent = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      runCatching { context.startActivity(intent) }.isSuccess
    }

    AsyncFunction("todayUsage") { app: String?, limit: Int ->
      todayUsage(app, limit)
    }

    AsyncFunction("todayUsageWithAccess") { app: String?, limit: Int ->
      val answer = mutableMapOf<String, Any>()
      answer["result"] = todayUsage(app, limit) { allowed ->
        // A refusal must also work on API 24 and 25, before java.time is available.
        answer["appUsageAccess"] =
          mapOf("allowed" to allowed, "observedAt" to System.currentTimeMillis().toDouble())
      }
      answer
    }
  }

  private fun hasUsageAccess(observe: ((Boolean) -> Unit)? = null): Boolean {
    val context = appContext.reactContext ?: return false
    val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
    val mode =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        appOps.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
      } else {
        @Suppress("DEPRECATION")
        appOps.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
      }
    // A default or unrecognized mode still blocks the read, but is not an explicit denial.
    when (mode) {
      AppOpsManager.MODE_ALLOWED -> observe?.invoke(true)
      AppOpsManager.MODE_IGNORED, AppOpsManager.MODE_ERRORED -> observe?.invoke(false)
    }
    return mode == AppOpsManager.MODE_ALLOWED
  }

  /**
   * Foreground time per app since local midnight, summed from resume and pause events so an app
   * still open counts up to now. Without Usage access Android returns nothing, which would read as
   * an empty day, so the permission is checked first and reported on its own.
   */
  private fun todayUsage(
    query: String?,
    count: Int,
    observe: ((Boolean) -> Unit)? = null,
  ): Map<String, Any> {
    val context = appContext.reactContext ?: return mapOf("status" to "unavailable")
    if (!hasUsageAccess(observe)) return mapOf("status" to "permission_required")
    if (Build.VERSION.SDK_INT < MIN_USAGE_READER_SDK) return mapOf("status" to "unavailable")
    val app = query?.trim()?.takeIf { it.isNotEmpty() }
    val limit = count.coerceIn(1, 50)
    val manager =
      context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager
        ?: return mapOf("status" to "unavailable")
    val zone = ZoneId.systemDefault()
    val now = ZonedDateTime.now(zone)
    val midnight = now.toLocalDate().atStartOfDay(zone)
    val start = midnight.toInstant().toEpochMilli()
    val end = now.toInstant().toEpochMilli()

    val totals = HashMap<String, Long>()
    // An app's time runs while any of its activities is resumed, so one activity stopping after
    // another of the same app resumed does not end it.
    val resumed = HashMap<String, MutableSet<String>>()
    val openSince = HashMap<String, Long>()
    // Read from before midnight so an app already open at midnight is known to be open then.
    val events = manager.queryEvents(midnight.minusDays(LOOKBACK_DAYS).toInstant().toEpochMilli(), end)
    val event = UsageEvents.Event()
    val powerEvents = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
    // Android does not always log DEVICE_STARTUP, so this boot's start also ends what was open before it.
    val bootedAt = System.currentTimeMillis() - SystemClock.elapsedRealtime()
    var pastBoot = false
    while (events.hasNextEvent()) {
      events.getNextEvent(event)
      if (!pastBoot && event.timeStamp >= bootedAt) {
        pastBoot = true
        openSince.clear()
        resumed.clear()
      }
      // Nothing is in the foreground while the phone is off. Apps open at shutdown count until
      // then; apps still open at startup missed their shutdown, so their end is unknown and dropped.
      if (powerEvents && event.eventType == UsageEvents.Event.DEVICE_SHUTDOWN) {
        for ((pkg, since) in openSince) add(totals, pkg, since, event.timeStamp, start)
        openSince.clear()
        resumed.clear()
        continue
      }
      if (powerEvents && event.eventType == UsageEvents.Event.DEVICE_STARTUP) {
        openSince.clear()
        resumed.clear()
        continue
      }
      val pkg = event.packageName ?: continue
      val activity = event.className ?: pkg
      when (event.eventType) {
        UsageEvents.Event.ACTIVITY_RESUMED -> {
          val open = resumed.getOrPut(pkg) { HashSet() }
          if (open.isEmpty()) openSince[pkg] = event.timeStamp
          open.add(activity)
        }
        UsageEvents.Event.ACTIVITY_PAUSED, UsageEvents.Event.ACTIVITY_STOPPED -> {
          val open = resumed[pkg] ?: continue
          if (!open.remove(activity) || open.isNotEmpty()) continue
          val since = openSince.remove(pkg) ?: continue
          add(totals, pkg, since, event.timeStamp, start)
        }
      }
    }
    if (pastBoot) for ((pkg, since) in openSince) add(totals, pkg, since, end, start)

    val pm = context.packageManager
    val rows =
      totals
        .filter { it.value > 0 }
        .map { (pkg, ms) -> Triple(label(pm, pkg), pkg, ms.coerceAtMost(end - start)) }
        .filter { (name, pkg) -> app == null || matches(app, name, pkg) }
        .sortedByDescending { it.third }
        .take(limit)
        .map { (name, pkg, ms) -> mapOf("name" to name, "packageName" to pkg, "foregroundMs" to ms.toDouble()) }

    val format = DateTimeFormatter.ISO_OFFSET_DATE_TIME
    return mapOf(
      "status" to "ok",
      "from" to midnight.format(format),
      "to" to now.format(format),
      "timeZone" to zone.id,
      "apps" to rows,
    )
  }

  /** Only the part of an interval after midnight counts toward today. */
  private fun add(totals: HashMap<String, Long>, pkg: String, from: Long, to: Long, midnight: Long) {
    val counted = to - maxOf(from, midnight)
    if (counted > 0) totals[pkg] = (totals[pkg] ?: 0L) + counted
  }

  private fun label(pm: PackageManager, pkg: String): String =
    runCatching { pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg).take(200)

  private fun matches(query: String, name: String, pkg: String): Boolean =
    name.contains(query, ignoreCase = true) || pkg.equals(query, ignoreCase = true)
}
