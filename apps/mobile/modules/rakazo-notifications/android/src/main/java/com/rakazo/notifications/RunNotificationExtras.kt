package com.rakazo.notifications

import android.os.Bundle

/** What the app reads when a status notification is tapped or muted. */
internal fun RunRecord.notificationExtras() = Bundle().apply {
  if (status == "completed") putString(RakazoNotificationService.EXTRA_RUN_ID, runId)
  putString("rakazo.spaceId", spaceId)
  putString("rakazo.botId", botId)
  putString("rakazo.threadId", threadId)
  // Muting keeps what asks the owner to act; the app reads this to tell them apart.
  putString(
    "kind",
    when (status) {
      "failed" -> "failure"
      "waiting_input" -> "help"
      "waiting_takeover" -> "takeover"
      else -> "completion"
    },
  )
  groupId?.takeIf(String::isNotBlank)?.let { putString("rakazo.groupId", it) }
}
