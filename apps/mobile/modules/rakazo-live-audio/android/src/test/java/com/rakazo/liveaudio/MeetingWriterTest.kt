package com.rakazo.liveaudio

import java.io.IOException
import java.util.concurrent.CountDownLatch
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MeetingWriterTest {
  @Test(timeout = 5000)
  fun stalledDiskKeepsContiguousAudioAndBoundsCapture() {
    val started = CountDownLatch(1)
    val resume = CountDownLatch(1)
    val saved = mutableListOf<Int>()
    val commits = mutableListOf<Int>()
    val errors = mutableListOf<Exception>()
    val writer = MeetingWriter(2, { _, bytes ->
      started.countDown()
      resume.await()
      saved.add(bytes.first().toInt())
    }, { commits.add(it) }, { errors.add(it) })
    try {
      assertTrue(writer.append(byteArrayOf(0, 0)))
      started.await()
      for (i in 1..4) assertTrue(writer.append(byteArrayOf(i.toByte(), 0)))
      assertFalse(writer.append(byteArrayOf(5, 0)))
      assertTrue(commits.isEmpty())
    } finally {
      resume.countDown()
      writer.finish(ByteArray(0), 0)
    }
    assertTrue(errors.isEmpty())
    assertEquals((0..5).toList(), saved)
    assertEquals(saved, commits)
  }

  @Test
  fun stopDrainsTheTailWithoutReportingAPartialSecondAsFull() {
    val sizes = mutableListOf<Int>()
    val commits = mutableListOf<Int>()
    val writer = MeetingWriter(4, { _, bytes -> sizes.add(bytes.size) }, { commits.add(it) }, { throw it })
    writer.append(ByteArray(4))
    writer.finish(ByteArray(4), 2)
    assertEquals(listOf(4, 2), sizes)
    assertEquals(listOf(0), commits)
  }

  @Test
  fun failedWriteEndsTheSequenceWithoutAcknowledgingLaterBlocks() {
    val errors = mutableListOf<Exception>()
    val commits = mutableListOf<Int>()
    val failure = IOException("Disk full")
    val writer = MeetingWriter(2, { index, _ -> if (index == 1) throw failure },
      { commits.add(it) }, { errors.add(it) })
    repeat(3) { writer.append(ByteArray(2)) }
    writer.finish(ByteArray(0), 0)
    assertEquals(listOf(failure), errors)
    assertEquals(listOf(0), commits)
  }

  @Test
  fun normalizedLevelKeepsSilenceAtZeroAndScalesSpeech() {
    assertEquals(0.0, normalizedMeetingLevel(0.0), 0.0001)
    assertEquals(0.0, normalizedMeetingLevel(0.001), 0.0001)
    val speech = normalizedMeetingLevel(0.063)
    assertTrue(speech in 0.5..0.75)
    assertEquals(1.0, normalizedMeetingLevel(0.8), 0.0001)
  }
}
