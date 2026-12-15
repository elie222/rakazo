package com.rakazo.liveaudio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/** Full-duplex 24 kHz mono PCM16 capture and playback with hardware AEC/NS. */
class RakazoLiveAudioModule : Module() {
  private val lock = Any()
  private val running = AtomicBoolean(false)
  private val muted = AtomicBoolean(false)
  private val generation = AtomicInteger(0)
  private val playQueue = LinkedBlockingQueue<Pair<Int, ByteArray>>()

  private var audioRecord: AudioRecord? = null
  private var audioTrack: AudioTrack? = null
  private var aec: AcousticEchoCanceler? = null
  private var ns: NoiseSuppressor? = null
  private var captureThread: Thread? = null
  private var playbackThread: Thread? = null
  private var previousAudioMode: Int? = null

  override fun definition() = ModuleDefinition {
    Name("RakazoLiveAudio")
    Events("onAudio", "onPlaybackDrained")

    AsyncFunction("start") { sampleRate: Int ->
      startEngine(sampleRate)
    }

    Function("play") { base64: String ->
      if (!running.get()) return@Function
      val bytes = try {
        Base64.decode(base64, Base64.DEFAULT)
      } catch (_: IllegalArgumentException) {
        return@Function
      }
      if (bytes.size >= 2) {
        playQueue.offer(generation.get() to bytes)
      }
    }

    Function("flush") {
      flushPlayback()
    }

    Function("setMuted") { isMuted: Boolean ->
      muted.set(isMuted)
    }

    AsyncFunction("stop") {
      stopEngine()
    }

    OnDestroy {
      stopEngine()
    }
  }

  private fun startEngine(sampleRate: Int) {
    synchronized(lock) {
      stopEngineLocked()

      val audioManager = appContext.reactContext?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      if (audioManager != null) {
        previousAudioMode = audioManager.mode
        audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
      }

      val minRecordBytes = AudioRecord.getMinBufferSize(
        sampleRate,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT
      )
      // ~40 ms chunks at 24 kHz mono PCM16 = 1920 bytes.
      val chunkBytes = ((sampleRate / 25) * 2).coerceAtLeast(1024)
      val recordBufferBytes = maxOf(minRecordBytes * 2, chunkBytes * 2)

      val recorder = AudioRecord(
        MediaRecorder.AudioSource.VOICE_COMMUNICATION,
        sampleRate,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
        recordBufferBytes
      )
      if (recorder.state != AudioRecord.STATE_INITIALIZED) {
        recorder.release()
        throw IllegalStateException("AudioRecord failed to initialize")
      }

      if (AcousticEchoCanceler.isAvailable()) {
        aec = AcousticEchoCanceler.create(recorder.audioSessionId)?.apply { enabled = true }
      }
      if (NoiseSuppressor.isAvailable()) {
        ns = NoiseSuppressor.create(recorder.audioSessionId)?.apply { enabled = true }
      }

      val minTrackBytes = AudioTrack.getMinBufferSize(
        sampleRate,
        AudioFormat.CHANNEL_OUT_MONO,
        AudioFormat.ENCODING_PCM_16BIT
      )
      val trackBufferBytes = maxOf(minTrackBytes * 2, chunkBytes * 2)
      val track = AudioTrack.Builder()
        .setAudioAttributes(
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()
        )
        .setAudioFormat(
          AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(sampleRate)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()
        )
        .setBufferSizeInBytes(trackBufferBytes)
        .setTransferMode(AudioTrack.MODE_STREAM)
        .build()

      audioRecord = recorder
      audioTrack = track
      playQueue.clear()
      generation.incrementAndGet()
      running.set(true)

      recorder.startRecording()
      track.play()

      captureThread = thread(start = true, name = "RakazoLiveCapture") {
        val buf = ByteArray(chunkBytes)
        while (running.get()) {
          val read = recorder.read(buf, 0, buf.size)
          if (read > 0 && !muted.get()) {
            val encoded = Base64.encodeToString(buf, 0, read, Base64.NO_WRAP)
            sendEvent("onAudio", mapOf("base64" to encoded))
          }
        }
      }

      playbackThread = thread(start = true, name = "RakazoLivePlayback") {
        var playedInCurrentBurst = false
        while (running.get()) {
          val item = try {
            playQueue.poll(120, TimeUnit.MILLISECONDS)
          } catch (_: InterruptedException) {
            break
          }
          if (item == null) {
            if (playedInCurrentBurst && running.get()) {
              playedInCurrentBurst = false
              sendEvent("onPlaybackDrained", emptyMap<String, Any>())
            }
            continue
          }
          val (gen, bytes) = item
          if (gen != generation.get()) continue
          playedInCurrentBurst = true
          track.write(bytes, 0, bytes.size)
        }
      }
    }
  }

  private fun flushPlayback() {
    synchronized(lock) {
      generation.incrementAndGet()
      playQueue.clear()
      val track = audioTrack ?: return
      if (!running.get()) return
      try {
        track.pause()
        track.flush()
        track.play()
      } catch (_: IllegalStateException) {
        // Track was already stopped during teardown.
      }
    }
  }

  private fun stopEngine() {
    synchronized(lock) {
      stopEngineLocked()
    }
  }

  private fun stopEngineLocked() {
    val wasRunning = running.getAndSet(false)
    generation.incrementAndGet()
    playQueue.clear()

    try {
      audioRecord?.stop()
    } catch (_: IllegalStateException) {
      // Already stopped.
    }
    try {
      audioTrack?.pause()
      audioTrack?.flush()
      audioTrack?.stop()
    } catch (_: IllegalStateException) {
      // Already stopped.
    }

    captureThread?.interrupt()
    playbackThread?.interrupt()
    captureThread = null
    playbackThread = null

    aec?.release()
    aec = null
    ns?.release()
    ns = null

    audioRecord?.release()
    audioRecord = null
    audioTrack?.release()
    audioTrack = null

    if (wasRunning) {
      val audioManager = appContext.reactContext?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      val prev = previousAudioMode
      if (audioManager != null && prev != null) {
        audioManager.mode = prev
      }
      previousAudioMode = null
    }
  }
}
