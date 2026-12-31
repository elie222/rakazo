package com.rakazo.tinyasr

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.GZIPInputStream
import kotlin.concurrent.thread
import kotlin.math.min
import kotlin.math.sqrt

private const val SAMPLE_RATE = 16_000
private const val CHUNK_SAMPLES = 4_096

/**
 * On-device TinyASR streaming recognizer for Android using AudioRecord (16 kHz mono PCM)
 * and the Apache-2.0 TinyASR C library via JNI.
 */
class RakazoTinyAsrModule : Module() {
  private val lock = Any()
  private val active = AtomicBoolean(false)
  private val finishRequested = AtomicBoolean(false)

  private var modelHandle = 0L
  private var loadedModelPath: String? = null
  private var sessionHandle = 0L
  private var audioRecord: AudioRecord? = null
  private var captureThread: Thread? = null

  override fun definition() = ModuleDefinition {
    Name("RakazoTinyAsr")
    Constant("isNativeAvailable") { TinyAsrJni.isAvailable }
    Events("onEvents", "onVolume", "onError", "onEnd")

    AsyncFunction("decompressGzip") { srcPath: String, dstPath: String ->
      val src = File(srcPath.removePrefix("file://"))
      val dst = File(dstPath.removePrefix("file://"))
      dst.parentFile?.mkdirs()
      GZIPInputStream(FileInputStream(src)).use { input ->
        FileOutputStream(dst).use { output ->
          val buf = ByteArray(64 * 1024)
          while (true) {
            val read = input.read(buf)
            if (read <= 0) break
            output.write(buf, 0, read)
          }
        }
      }
    }

    AsyncFunction("loadModel") { asrPath: String, vadPath: String ->
      if (!TinyAsrJni.isAvailable) {
        throw IllegalStateException("TinyASR native library is not linked in this build.")
      }
      val cleanAsr = asrPath.removePrefix("file://")
      val cleanVad = vadPath.removePrefix("file://")
      synchronized(lock) {
        if (loadedModelPath == cleanAsr && modelHandle != 0L) return@synchronized
        stopLocked(finish = false, emitEnd = false)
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
      synchronized(lock) {
        stopLocked(finish = false, emitEnd = false)
        unloadModelLocked()
      }
    }

    AsyncFunction("start") { lang: String ->
      if (!TinyAsrJni.isAvailable) {
        throw IllegalStateException("TinyASR native library is not linked in this build.")
      }
      synchronized(lock) {
        if (modelHandle == 0L) throw IllegalStateException("TinyASR model is not loaded.")
        stopLocked(finish = false, emitEnd = false)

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

        sessionHandle = session
        audioRecord = recorder
        finishRequested.set(false)
        active.set(true)
        recorder.startRecording()

        captureThread = thread(start = true, name = "RakazoTinyAsr") {
          val pcm16 = ShortArray(CHUNK_SAMPLES)
          val pcmF32 = FloatArray(CHUNK_SAMPLES)
          while (active.get()) {
            val read = try {
              recorder.read(pcm16, 0, pcm16.size)
            } catch (_: IllegalStateException) {
              break
            }
            if (read < 0) {
              sendEvent("onError", mapOf("error" to "audio-capture"))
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
          synchronized(lock) {
            if (sessionHandle == session) sessionHandle = 0L
          }
          TinyAsrJni.nativeSessionFree(session)
          sendEvent("onEnd", emptyMap<String, Any>())
        }
      }
    }

    Function("stop") {
      synchronized(lock) {
        stopLocked(finish = true, emitEnd = false)
      }
    }

    Function("abort") {
      synchronized(lock) {
        stopLocked(finish = false, emitEnd = false)
      }
    }

    OnDestroy {
      synchronized(lock) {
        stopLocked(finish = false, emitEnd = false)
        unloadModelLocked()
      }
    }
  }

  private fun stopLocked(finish: Boolean, emitEnd: Boolean) {
    finishRequested.set(finish)
    val wasActive = active.getAndSet(false)
    val recorder = audioRecord
    audioRecord = null
    try {
      recorder?.stop()
    } catch (_: IllegalStateException) {
      // already stopped
    }
    recorder?.release()
    val worker = captureThread
    captureThread = null
    if (!finish && worker != null && worker != Thread.currentThread()) {
      worker.interrupt()
      try {
        worker.join(300)
      } catch (_: InterruptedException) {
        // best-effort teardown
      }
    }
    if (emitEnd && wasActive && worker == null) {
      sendEvent("onEnd", emptyMap<String, Any>())
    }
  }

  private fun unloadModelLocked() {
    if (modelHandle != 0L) {
      TinyAsrJni.nativeFreeModel(modelHandle)
      modelHandle = 0L
    }
    loadedModelPath = null
  }
}
