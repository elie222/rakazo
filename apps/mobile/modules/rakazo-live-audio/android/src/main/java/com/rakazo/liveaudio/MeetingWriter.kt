package com.rakazo.liveaudio

import java.util.concurrent.ArrayBlockingQueue
import kotlin.concurrent.thread

/** The microphone transfers ownership of each full second without waiting for disk I/O. */
internal class MeetingWriter(
  blockSize: Int,
  write: (Int, ByteArray) -> Unit,
  committed: (Int) -> Unit,
  failed: (Exception) -> Unit
) {
  // Five seconds of backlog plus one slot reserved for the end marker.
  private val pending = ArrayBlockingQueue<ByteArray>(6)
  private val worker = thread(name = "meeting-writer") {
    try {
      var index = 0
      while (true) {
        val audio = pending.take()
        if (audio.isEmpty()) break
        write(index, audio)
        if (audio.size == blockSize) committed(index)
        index++
      }
    } catch (error: Exception) {
      failed(error)
    }
  }

  /** False means this block was accepted, but capture must stop before the next read. */
  fun append(block: ByteArray): Boolean {
    pending.add(block)
    return pending.remainingCapacity() > 1
  }

  fun finish(block: ByteArray, used: Int) {
    if (used > 0) pending.add(block.copyOf(used))
    pending.add(ByteArray(0))
    worker.join()
  }
}
