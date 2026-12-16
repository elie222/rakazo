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
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread

/** Full-duplex 24 kHz mono PCM16 capture and playback with hardware AEC/NS. */
class RakazoLiveAudioModule : Module() {
  private val lock = Any()
  private val playbackLock = Any()
  private val running = AtomicBoolean(false)
  private val muted = AtomicBoolean(false)
  private val muteGeneration = AtomicInteger(0)
  private val sessionCounter = AtomicInteger(0)
  private val playbackGeneration = AtomicInteger(0)
  private val writtenFrames = AtomicLong(0)
  private val playQueue = LinkedBlockingQueue<Pair<Int, ByteArray>>()

  private var meeting: MeetingCapture? = null
  private var interruptedMeeting: String? = null
  private var audioRecord: AudioRecord? = null
  private var audioTrack: AudioTrack? = null
  private var aec: AcousticEchoCanceler? = null
  private var ns: NoiseSuppressor? = null
  private var captureThread: Thread? = null
  private var playbackThread: Thread? = null
  private var previousAudioMode: Int? = null

  override fun definition() = ModuleDefinition {
    Name("RakazoLiveAudio")
    Events("onAudio", "onPlaybackDrained", "onMeetingBlock", "onMeetingError")

    AsyncFunction("startMeeting") { uri: String, sampleRate: Int ->
      synchronized(lock) {
        check(meeting == null && !running.get())
        meeting = MeetingCapture(uri, appContext.persistentFilesDirectory, sampleRate,
          { index -> sendEvent("onMeetingBlock", mapOf("uri" to uri, "index" to index)) },
          { sendEvent("onMeetingError", mapOf("uri" to uri)) })
      }
    }

    AsyncFunction("stopMeeting") { uri: String ->
      synchronized(lock) {
        if (interruptedMeeting == uri) return@synchronized
        val current = checkNotNull(meeting)
        check(current.uri == uri)
        meeting = null
        current.stop()
      }
    }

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
        playQueue.offer(playbackGeneration.get() to bytes)
      }
    }

    Function("flush") {
      flushPlayback()
    }

    Function("setMuted") { isMuted: Boolean ->
      muted.set(isMuted)
      muteGeneration.incrementAndGet()
    }

    AsyncFunction("stop") {
      stopEngine()
    }

    OnDestroy {
      synchronized(lock) {
        runCatching { meeting?.stop() }
        meeting = null
      }
      stopEngine()
    }
  }

  private fun startEngine(sampleRate: Int) {
    synchronized(lock) {
      meeting?.let {
        meeting = null
        interruptedMeeting = runCatching { it.stop(); it.uri }.getOrNull()
        sendEvent("onMeetingError", mapOf("uri" to it.uri))
      }
      stopEngineLocked()

      try {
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
        audioRecord = recorder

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
        audioTrack = track

        val mySession = sessionCounter.incrementAndGet()
        playQueue.clear()
        playbackGeneration.incrementAndGet()
        writtenFrames.set(0)
        running.set(true)

        recorder.startRecording()
        track.play()

        captureThread = thread(start = true, name = "RakazoLiveCapture") {
          val buf = ByteArray(chunkBytes)
          while (running.get() && sessionCounter.get() == mySession) {
            val muteGenBefore = muteGeneration.get()
            val mutedBefore = muted.get()
            val read = try {
              recorder.read(buf, 0, buf.size)
            } catch (_: IllegalStateException) {
              break
            }
            if (
              read > 0 &&
              running.get() &&
              sessionCounter.get() == mySession &&
              !mutedBefore &&
              !muted.get() &&
              muteGeneration.get() == muteGenBefore
            ) {
              val encoded = Base64.encodeToString(buf, 0, read, Base64.NO_WRAP)
              sendEvent("onAudio", mapOf("base64" to encoded))
            }
          }
        }

        playbackThread = thread(start = true, name = "RakazoLivePlayback") {
          var playedInCurrentBurst = false
          var burstGen = playbackGeneration.get()
          while (running.get() && sessionCounter.get() == mySession) {
            val item = try {
              playQueue.poll(120, TimeUnit.MILLISECONDS)
            } catch (_: InterruptedException) {
              break
            }
            if (item == null) {
              if (playedInCurrentBurst && running.get() && sessionCounter.get() == mySession) {
                if (burstGen == playbackGeneration.get()) {
                  waitForTrackDrain(track, mySession, burstGen)
                }
                if (running.get() && sessionCounter.get() == mySession && burstGen == playbackGeneration.get()) {
                  playedInCurrentBurst = false
                  sendEvent("onPlaybackDrained", emptyMap<String, Any>())
                }
              }
              continue
            }
            val (gen, bytes) = item
            synchronized(playbackLock) {
              if (!running.get() || sessionCounter.get() != mySession || gen != playbackGeneration.get()) {
                return@synchronized
              }
              burstGen = gen
              playedInCurrentBurst = true
              val written = track.write(bytes, 0, bytes.size)
              if (written > 0) {
                writtenFrames.addAndGet((written / 2).toLong())
              }
            }
          }
        }
      } catch (t: Throwable) {
        stopEngineLocked()
        throw t
      }
    }
  }

  private fun waitForTrackDrain(track: AudioTrack, mySession: Int, expectedGen: Int) {
    val deadline = System.currentTimeMillis() + 400L
    while (
      running.get() &&
      sessionCounter.get() == mySession &&
      playbackGeneration.get() == expectedGen &&
      playQueue.isEmpty() &&
      System.currentTimeMillis() < deadline
    ) {
      val head = try {
        track.playbackHeadPosition.toLong() and 0xffffffffL
      } catch (_: IllegalStateException) {
        return
      }
      if (head >= writtenFrames.get()) return
      try {
        Thread.sleep(20)
      } catch (_: InterruptedException) {
        return
      }
    }
  }

  private fun flushPlayback() {
    synchronized(playbackLock) {
      playbackGeneration.incrementAndGet()
      writtenFrames.set(0)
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
    running.set(false)
    sessionCounter.incrementAndGet()
    playbackGeneration.incrementAndGet()
    writtenFrames.set(0)
    playQueue.clear()

    val recordToClose = audioRecord
    val trackToClose = audioTrack
    val capture = captureThread
    val playback = playbackThread
    audioRecord = null
    audioTrack = null
    captureThread = null
    playbackThread = null

    try {
      recordToClose?.stop()
    } catch (_: IllegalStateException) {
      // Already stopped.
    }
    synchronized(playbackLock) {
      try {
        trackToClose?.pause()
        trackToClose?.flush()
        trackToClose?.stop()
      } catch (_: IllegalStateException) {
        // Already stopped.
      }
    }

    capture?.interrupt()
    playback?.interrupt()
    try {
      capture?.join(200)
    } catch (_: InterruptedException) {
      // Best-effort join during teardown.
    }
    try {
      playback?.join(200)
    } catch (_: InterruptedException) {
      // Best-effort join during teardown.
    }

    aec?.release()
    aec = null
    ns?.release()
    ns = null

    recordToClose?.release()
    trackToClose?.release()

    val prev = previousAudioMode
    if (prev != null) {
      val audioManager = appContext.reactContext?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
      audioManager?.mode = prev
      previousAudioMode = null
    }
  }
}
