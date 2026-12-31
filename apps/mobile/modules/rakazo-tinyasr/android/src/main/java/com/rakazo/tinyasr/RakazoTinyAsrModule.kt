package com.rakazo.tinyasr

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.locks.ReentrantLock
import java.util.zip.GZIPInputStream
import kotlin.concurrent.thread
import kotlin.concurrent.withLock
import kotlin.math.min
import kotlin.math.sqrt

private const val SAMPLE_RATE = 16_000
private const val CHUNK_SAMPLES = 4_096
private const val IO_BUFFER_BYTES = 64 * 1024

/**
 * On-device TinyASR streaming recognizer for Android using AudioRecord (16 kHz mono PCM)
 * and the Apache-2.0 TinyASR C library via JNI.
 */
class RakazoTinyAsrModule : Module() {
  private val lock = ReentrantLock()
  private val sessionIdle = lock.newCondition()
  private val active = AtomicBoolean(false)
  private val finishRequested = AtomicBoolean(false)

  private var modelHandle = 0L
  private var loadedModelPath: String? = null
  private var activeSession = false
  private var audioRecord: AudioRecord? = null
  private var captureThread: Thread? = null

  override fun definition() = ModuleDefinition {
    Name("RakazoTinyAsr")
    Constant("isNativeAvailable") { TinyAsrJni.isAvailable }
    Events("onEvents", "onVolume", "onError", "onEnd")

    AsyncFunction("decompressGzip") {
      srcPath: String,
      dstPath: String,
      expectedSha256: String,
      maxDecompressedBytes: Long ->
      if (expectedSha256.isBlank() || maxDecompressedBytes <= 0L) {
        throw IllegalArgumentException("Invalid TinyASR integrity parameters.")
      }
      val src = File(srcPath.removePrefix("file://"))
      val dst = File(dstPath.removePrefix("file://"))
      val actualSha256 = sha256Hex(src)
      if (!actualSha256.equals(expectedSha256, ignoreCase = true)) {
        throw SecurityException("TinyASR model integrity check failed.")
      }
      dst.parentFile?.mkdirs()
      try {
        GZIPInputStream(FileInputStream(src)).use { input ->
          FileOutputStream(dst).use { output ->
            val buf = ByteArray(IO_BUFFER_BYTES)
            var totalWritten = 0L
            while (true) {
              val read = input.read(buf)
              if (read <= 0) break
              totalWritten += read
              if (totalWritten > maxDecompressedBytes) {
                throw IllegalStateException("Decompressed TinyASR model exceeds size limit.")
              }
              output.write(buf, 0, read)
            }
          }
        }
      } catch (t: Throwable) {
        dst.delete()
        throw t
      }
    }

    AsyncFunction("loadModel") { asrPath: String, vadPath: String ->
      if (!TinyAsrJni.isAvailable) {
        throw IllegalStateException("TinyASR native library is not linked in this build.")
      }
      val cleanAsr = asrPath.removePrefix("file://")
      val cleanVad = vadPath.removePrefix("file://")
      lock.withLock {
        if (loadedModelPath == cleanAsr && modelHandle != 0L) return@withLock
        stopAndWaitForSessionLocked()
        unloadModelLocked()
        val threads = min(4, Runtime.getRuntime().availableProcessors()).coerceAtLeast(1)
        val handle = TinyAsrJni.nativeLoadFile(cleanAsr, cleanVad, threads)
        if (handle == 0L) {
          throw IllegalStateException("Could not load TinyASR model.")
        }
        modelHandle = handle
        loadedModelPath = cleanAsr
      }
    }

    AsyncFunction("unloadModel") {
      lock.withLock {
        stopAndWaitForSessionLocked()
        unloadModelLocked()
      }
    }

    AsyncFunction("start") { lang: String ->
      if (!TinyAsrJni.isAvailable) {
        throw IllegalStateException("TinyASR native library is not linked in this build.")
      }
      lock.withLock {
        stopAndWaitForSessionLocked()
        if (modelHandle == 0L) throw IllegalStateException("TinyASR model is not loaded.")

        val session = TinyAsrJni.nativeSessionNew(modelHandle, lang)
        if (session == 0L) {
          throw IllegalStateException("Could not start TinyASR session for $lang.")
        }

        val minBytes = AudioRecord.getMinBufferSize(
          SAMPLE_RATE,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT
        )
        val bufferBytes = maxOf(minBytes * 2, CHUNK_SAMPLES * 2 * 2)
        val recorder = AudioRecord(
          MediaRecorder.AudioSource.VOICE_RECOGNITION,
          SAMPLE_RATE,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          bufferBytes
        )
        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
          recorder.release()
          TinyAsrJni.nativeSessionFree(session)
          throw IllegalStateException("AudioRecord failed to initialize.")
        }

        try {
          recorder.startRecording()
          audioRecord = recorder
          finishRequested.set(false)
          active.set(true)
          activeSession = true

          captureThread = thread(start = true, name = "RakazoTinyAsr") {
            try {
              val pcm16 = ShortArray(CHUNK_SAMPLES)
              val pcmF32 = FloatArray(CHUNK_SAMPLES)
              while (active.get()) {
                val read = try {
                  recorder.read(pcm16, 0, pcm16.size)
                } catch (_: IllegalStateException) {
                  break
                }
                if (read < 0) {
                  if (active.get()) {
                    sendEvent("onError", mapOf("error" to "audio-capture"))
                  }
                  break
                }
                if (read > 0) {
                  var sumSq = 0.0
                  for (i in 0 until read) {
                    val sample = pcm16[i] / 32768.0f
                    pcmF32[i] = sample
                    sumSq += sample * sample
                  }
                  val rms = sqrt(sumSq / read)
                  val level = (rms * 8.0).coerceIn(0.0, 1.0)
                  sendEvent("onVolume", mapOf("level" to level))

                  val json = TinyAsrJni.nativeSessionPush(session, pcmF32, read)
                  if (!json.isNullOrEmpty() && json != "[]") {
                    sendEvent("onEvents", mapOf("json" to json))
                  }
                }
              }
              if (finishRequested.getAndSet(false)) {
                val finalJson = TinyAsrJni.nativeSessionFinish(session)
                if (!finalJson.isNullOrEmpty() && finalJson != "[]") {
                  sendEvent("onEvents", mapOf("json" to finalJson))
                }
              }
            } finally {
              try {
                recorder.stop()
              } catch (_: IllegalStateException) {
                // already stopped
              }
              recorder.release()
              TinyAsrJni.nativeSessionFree(session)
              lock.withLock {
                if (audioRecord === recorder) audioRecord = null
                if (captureThread === Thread.currentThread()) captureThread = null
                activeSession = false
                sessionIdle.signalAll()
              }
              sendEvent("onEnd", emptyMap<String, Any>())
            }
          }
        } catch (t: Throwable) {
          active.set(false)
          activeSession = false
          if (audioRecord === recorder) audioRecord = null
          captureThread = null
          try {
            recorder.stop()
          } catch (_: IllegalStateException) {
            // already stopped
          }
          recorder.release()
          TinyAsrJni.nativeSessionFree(session)
          sessionIdle.signalAll()
          throw t
        }
      }
    }

    Function("stop") {
      lock.withLock {
        requestStopLocked(finish = true)
      }
    }

    Function("abort") {
      lock.withLock {
        requestStopLocked(finish = false)
      }
    }

    OnDestroy {
      lock.withLock {
        stopAndWaitForSessionLocked()
        unloadModelLocked()
      }
    }
  }

  private fun requestStopLocked(finish: Boolean) {
    finishRequested.set(finish)
    active.set(false)
    try {
      audioRecord?.stop()
    } catch (_: IllegalStateException) {
      // already stopped
    }
    val worker = captureThread
    if (!finish && worker != null && worker != Thread.currentThread()) {
      worker.interrupt()
    }
  }

  private fun stopAndWaitForSessionLocked() {
    while (activeSession) {
      check(captureThread !== Thread.currentThread()) {
        "Cannot await TinyASR session teardown from the capture thread."
      }
      requestStopLocked(finish = false)
      sessionIdle.awaitUninterruptibly()
    }
  }

  private fun unloadModelLocked() {
    check(!activeSession) { "Cannot free TinyASR model while a session is active." }
    if (modelHandle != 0L) {
      TinyAsrJni.nativeFreeModel(modelHandle)
      modelHandle = 0L
    }
    loadedModelPath = null
  }

  private fun sha256Hex(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    FileInputStream(file).use { input ->
      val buf = ByteArray(IO_BUFFER_BYTES)
      while (true) {
        val read = input.read(buf)
        if (read <= 0) break
        digest.update(buf, 0, read)
      }
    }
    return digest.digest().joinToString("") { byte -> "%02x".format(byte) }
  }
}
