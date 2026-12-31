package com.rakazo.notifications

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SenderPushTest {
  private fun push(kind: String = "message") = JSONObject(
    mapOf(
      "notificationTitle" to "Bot",
      "notificationBody" to "Reply preview",
      "botId" to "bot",
      "threadId" to "thread",
      "kind" to kind,
    )
  )

  @Test
  fun `a Rakazo push without a session is dropped instead of handed to Expo`() {
    assertEquals(
      PushDisposition.DROP,
      SenderPush.disposition(push(), hasSession = { false }, openThread = { false }, foreground = { false }),
    )
  }

  @Test
  fun `a push with a session posts`() {
    assertEquals(
      PushDisposition.POST,
      SenderPush.disposition(push(), hasSession = { true }, openThread = { false }, foreground = { false }),
    )
  }

  @Test
  fun `a message without the Rakazo push copy still goes to Expo without a session`() {
    assertEquals(
      PushDisposition.EXPO,
      SenderPush.disposition(JSONObject(mapOf("kind" to "other")), hasSession = { false }, openThread = { false }, foreground = { false }),
    )
  }

  @Test
  fun `a plain push, whose title Expo renders, still goes to Expo`() {
    // Registrations without sender support get Expo's own title and text beside this data.
    assertEquals(
      PushDisposition.EXPO,
      SenderPush.disposition(
        JSONObject(mapOf("botId" to "bot", "threadId" to "thread", "kind" to "completion")),
        hasSession = { true },
        openThread = { false },
        foreground = { false },
      ),
    )
  }

  @Test
  fun `only an opted-in background push may play sound`() {
    val silent = push("help")
    val audible = push("help").put("notificationSound", true)
    assertFalse(SenderPush.shouldPlaySound(silent, foreground = false))
    assertFalse(SenderPush.shouldPlaySound(audible, foreground = true))
    assertTrue(SenderPush.shouldPlaySound(audible, foreground = false))
  }

  @Test
  fun `a push shows its send time unless that is missing or ahead of the phone`() {
    assertEquals(1_000L, SenderPush.shownTime(1_000L, now = 5_000L))
    assertEquals(5_000L, SenderPush.shownTime(0L, now = 5_000L))
    assertEquals(5_000L, SenderPush.shownTime(6_000L, now = 5_000L))
  }

  @Test
  fun `an open thread and finished foreground work stay quiet`() {
    assertEquals(
      PushDisposition.DROP,
      SenderPush.disposition(push(), hasSession = { true }, openThread = { true }, foreground = { false }),
    )
    assertEquals(
      PushDisposition.DROP,
      SenderPush.disposition(push("completion"), hasSession = { true }, openThread = { false }, foreground = { true }),
    )
    assertEquals(
      PushDisposition.POST,
      SenderPush.disposition(push("completion"), hasSession = { true }, openThread = { false }, foreground = { false }),
    )
  }
}
