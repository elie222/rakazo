package com.rakazo.liveaudio

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.net.Uri
import java.io.File
import kotlin.concurrent.thread

/** Only full, committed seconds cross the bridge. Stop also commits the remaining samples. */
internal class MeetingCapture(
  val uri: String,
  documents: File,
  private val sampleRate: Int,
  private val committed: (Int) -> Unit,
  private val failed: () -> Unit
) {
  private val folder = File(requireNotNull(Uri.parse(uri).path)).canonicalFile
  private val worker: Thread
  private val recorder: AudioRecord
  @Volatile private var running = true
  private var failure: Exception? = null

  init {
    require(folder.startsWith(File(documents, "meetings").canonicalFile))
    require(File(folder, "meeting.json").isFile && sampleRate in 1..192000)
    val channel = AudioFormat.CHANNEL_IN_MONO
    val encoding = AudioFormat.ENCODING_PCM_16BIT
    val minBytes = AudioRecord.getMinBufferSize(sampleRate, channel, encoding)
    require(minBytes > 0)
    recorder = AudioRecord(MediaRecorder.AudioSource.MIC, sampleRate, channel, encoding,
      maxOf(minBytes * 2, sampleRate))
    try {
      recorder.startRecording()
      check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING)
      worker = thread(name = "meeting-capture") { capture() }
    } catch (error: Exception) {
      recorder.release()
      throw error
    }
  }

  private fun capture() {
    val block = ByteArray(sampleRate * 2)
    var index = 0
    var used = 0
    try {
      while (running) {
        val count = try {
          recorder.read(block, used, minOf(block.size - used, 1920))
        } catch (_: IllegalStateException) {
          AudioRecord.ERROR_INVALID_OPERATION
        }
        if (count <= 0) {
          if (used > 0) write(index, block, used)
          if (running) failed()
          return
        }
        used += count
        if (used == block.size) {
          write(index, block, used)
          used = 0
          committed(index++)
        }
      }
      if (used > 0) write(index, block, used)
    } catch (error: Exception) {
      failure = error
      failed()
    } finally {
      recorder.release()
    }
  }

  private fun write(index: Int, block: ByteArray, length: Int) {
    val target = File(folder, "$index.pcm")
    check(!target.exists())
    val temporary = File(folder, "$index.pcm.partial")
    temporary.outputStream().use {
      it.write(block, 0, length)
      it.fd.sync()
    }
    check(temporary.renameTo(target))
  }

  fun stop() {
    running = false
    // Unblock read even on a route change. The capture thread owns release.
    runCatching { recorder.stop() }
    worker.join()
    failure?.let { throw it }
  }
}
