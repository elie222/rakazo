package com.rakazo.notifications

import android.os.Bundle

/** What the app reads when a status notification is tapped or muted. */
internal fun notificationExtras(run: RunRecord) = Bundle().apply {
  if (run.status == "completed") putString(RakazoNotificationService.EXTRA_RUN_ID, run.runId)
  putString("rakazo.spaceId", run.spaceId)
  putString("rakazo.botId", run.botId)
  putString("rakazo.threadId", run.threadId)
  // Muting keeps what asks the owner to act; the app reads this to tell them apart.
  putString(
    "kind",
    when (run.status) {
      "failed" -> "failure"
      "waiting_input" -> "help"
      "waiting_takeover" -> "takeover"
      else -> "completion"
    },
  )
  run.groupId?.takeIf(String::isNotBlank)?.let { putString("rakazo.groupId", it) }
}
