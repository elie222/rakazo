package com.rakazo.calendar

import android.content.Intent
import android.provider.AlarmClock
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** Hands alarms and timers to the phone's Clock app, which never reports back what it saved. */
class RakazoAlarmsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("RakazoAlarms")

    Function("setAlarm") { hour: Int, minute: Int, label: String ->
      open(
        Intent(AlarmClock.ACTION_SET_ALARM)
          .putExtra(AlarmClock.EXTRA_HOUR, hour)
          .putExtra(AlarmClock.EXTRA_MINUTES, minute)
          .putExtra(AlarmClock.EXTRA_MESSAGE, label),
      )
    }

    Function("startTimer") { seconds: Int, label: String ->
      open(
        Intent(AlarmClock.ACTION_SET_TIMER)
          .putExtra(AlarmClock.EXTRA_LENGTH, seconds)
          .putExtra(AlarmClock.EXTRA_MESSAGE, label),
      )
    }
  }

  /** False when no app on this phone accepts the request. */
  private fun open(intent: Intent): Boolean {
    val context = appContext.reactContext ?: return false
    // Skipping the Clock app's own screen also makes it remove a one-time alarm once it has rung.
    intent.putExtra(AlarmClock.EXTRA_SKIP_UI, true).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    return runCatching { context.startActivity(intent) }.isSuccess
  }
}
