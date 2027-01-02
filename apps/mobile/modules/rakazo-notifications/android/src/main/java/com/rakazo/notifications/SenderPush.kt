package com.rakazo.notifications

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Person
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Base64
import android.util.Log
import org.json.JSONObject

internal enum class PushDisposition { EXPO, DROP, POST }

/**
 * Builds that register sender support get message pushes as data only, because Expo's
 * notification messages bypass app code in the background. Anything without that copy is
 * left to Expo.
 */
internal object SenderPush {
  private const val MAX_AVATAR_CHARS = 1400
  private const val MAX_AVATAR_PIXELS = 96

  /** Its own ID per thread, as Expo's had, so the poller's fallback post never replaces it. */
  fun notificationId(threadId: String) = "push:$threadId".hashCode()

  /**
   * Decides a message push without Android calls, so the policy stays unit-testable. A Rakazo
   * push with no stored session belongs to an account that signed out or left for another
   * server; it is dropped here, because handing it back to Expo would still show it.
   */
  fun disposition(
    data: JSONObject,
    hasSession: () -> Boolean,
    openThread: () -> Boolean,
    foreground: () -> Boolean,
  ): PushDisposition {
    if (data.optString("notificationTitle").isBlank()) return PushDisposition.EXPO
    if (data.optString("botId").isBlank()) return PushDisposition.EXPO
    if (data.optString("threadId").isBlank()) return PushDisposition.EXPO
    if (!hasSession()) return PushDisposition.DROP
    if (openThread()) return PushDisposition.DROP
    // Matches the app's foreground handler: finished work is already on screen.
    if (data.optString("kind") == "completion" && foreground()) return PushDisposition.DROP
    return PushDisposition.POST
  }

  fun present(context: Context, data: JSONObject, sentTime: Long): Boolean {
    val foreground by lazy { inForeground() }
    return when (
      disposition(
        data,
        { NotificationStorage(context).token.isNotBlank() },
        { RakazoNotificationService.isOpenThread(data.optString("botId"), data.optString("threadId")) },
        { foreground },
      )
    ) {
      PushDisposition.EXPO -> false
      PushDisposition.DROP -> true
      PushDisposition.POST ->
        runCatching {
            post(context, data, data.optString("notificationTitle"), data.optString("botId"), data.optString("threadId"), foreground, sentTime)
          }
          .onFailure { Log.w("RakazoSenderPush", "Could not post push", it) }
          .isSuccess
    }
  }

  internal fun shouldPlaySound(data: JSONObject, foreground: Boolean): Boolean =
    !foreground && data.optBoolean("notificationSound")

  /** When the push was sent, so a late delivery reads as late. FCM reports 0 when it has no time. */
  internal fun shownTime(sentTime: Long, now: Long): Long = if (sentTime in 1..now) sentTime else now

  private fun post(
    context: Context,
    data: JSONObject,
    title: String,
    botId: String,
    threadId: String,
    foreground: Boolean,
    sentTime: Long,
  ) {
    val body = data.optString("notificationBody")
    val time = shownTime(sentTime, System.currentTimeMillis())
    // Like the app's foreground handler, a push that arrives while the app is open stays quiet.
    val channel = when {
      foreground && Build.VERSION.SDK_INT < 31 -> Channels.LIVE
      data.optString("kind") in setOf("help", "takeover", "failure") &&
        data.optBoolean("attention", true) -> Channels.ATTENTION
      else -> Channels.MESSAGES
    }
    createRakazoChannels(context)
    @Suppress("DEPRECATION")
    val builder = (if (Build.VERSION.SDK_INT >= 26) Notification.Builder(context, channel) else Notification.Builder(context))
      .setSmallIcon(R.drawable.ic_rakazo_notification)
      .setContentTitle(title)
      .setContentText(body)
      .setWhen(time)
      .setShowWhen(true)
      .setStyle(Notification.BigTextStyle().bigText(body))
      .setContentIntent(openThread(context, data, botId, threadId))
      .setAutoCancel(true)
      .setCategory(Notification.CATEGORY_MESSAGE)
      .apply { if (data.has("notificationBadge")) setNumber(data.optInt("notificationBadge")) }
      .apply {
        if (!shouldPlaySound(data, foreground)) withoutSound()
        else if (Build.VERSION.SDK_INT < 26) setDefaults(Notification.DEFAULT_SOUND)
      }
      .addExtras(Bundle().apply {
        putString("rakazo.botId", botId)
        putString("rakazo.threadId", threadId)
        // Muting keeps a question, takeover or failure; the app reads this to tell them apart.
        data.optString("kind").takeIf(String::isNotBlank)?.let { putString("kind", it) }
        if (data.has("attention")) putBoolean("attention", data.optBoolean("attention"))
        data.optString("runId").takeIf(String::isNotBlank)?.let { putString(RakazoNotificationService.EXTRA_RUN_ID, it) }
        data.optString("groupId").takeIf(String::isNotBlank)?.let { putString("rakazo.groupId", it) }
      })
    runCatching { addSender(context, builder, data, title, body, time) }
      .onFailure { Log.w("RakazoSenderPush", "Posting without the sender", it) }
    context.getSystemService(NotificationManager::class.java).notify(notificationId(threadId), builder.build())
  }

  private fun addSender(context: Context, builder: Notification.Builder, data: JSONObject, title: String, body: String, time: Long) {
    val sender = data.optJSONObject("sender") ?: return
    val name = sender.optString("name").takeIf(String::isNotBlank) ?: return
    val portrait = portrait(sender.optString("avatar"))
    portrait?.let(builder::setLargeIcon)
    if (Build.VERSION.SDK_INT < 28) return
    val person = Person.Builder()
      .setName(name)
      .setKey(sender.optString("botId").ifBlank { name })
      .apply { portrait?.let { setIcon(Icon.createWithBitmap(it)) } }
      .build()
    val user = Person.Builder().setName(context.applicationInfo.loadLabel(context.packageManager)).build()
    // The title says why it alerted ("… failed"), so it stays as the heading above the sender.
    val style = Notification.MessagingStyle(user).addMessage(body, time, person)
      .setConversationTitle(title).setGroupConversation(true)
    builder.setStyle(style)
  }

  private fun portrait(encoded: String): Bitmap? = runCatching {
    if (encoded.isBlank() || encoded.length > MAX_AVATAR_CHARS) return@runCatching null
    val bytes = Base64.decode(encoded, Base64.DEFAULT)
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth !in 1..MAX_AVATAR_PIXELS || bounds.outHeight !in 1..MAX_AVATAR_PIXELS) null
    else BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
  }.getOrNull()

  private fun openThread(context: Context, data: JSONObject, botId: String, threadId: String): PendingIntent {
    val groupId = data.optString("groupId")
    val owner = if (groupId.isNotBlank()) "group-thread?groupId=${Uri.encode(groupId)}" else "thread?botId=${Uri.encode(botId)}"
    val messageId = data.optString("messageId")
    val messageParam = if (messageId.isNotBlank()) "&messageId=${Uri.encode(messageId)}" else ""
    val link = "rakazo://$owner&spaceId=${Uri.encode(data.optString("spaceId"))}&threadId=${Uri.encode(threadId)}$messageParam"
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(link)).setPackage(context.packageName).apply {
      flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    return PendingIntent.getActivity(
      context,
      threadId.hashCode(),
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
  }

  private fun inForeground(): Boolean {
    val process = ActivityManager.RunningAppProcessInfo()
    ActivityManager.getMyMemoryState(process)
    return process.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
  }
}
