package com.rakazo.liveaudio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread

/**
 * Speech held back before it plays, so a chunk that comes late leaves no gap. It grows on gaps.
 * Providers send up to 100 ms at a time, so even the shortest lead waits for a second chunk.
 */
private const val MIN_LEAD_MS = 150L
private const val MAX_LEAD_MS = 450L
private const val LEAD_STEP_MS = 100L
/** Given back after each reply without a gap, so one bad moment does not slow the rest of a call. */
private const val LEAD_RECOVERY_MS = 20L
/** Speech that resumes this soon after running dry was one sentence with a hole in it. */
private const val GAP_LIMIT_MS = 350L

/**
 * Full-duplex 24 kHz mono PCM16 capture and playback with hardware AEC/NS.
 *
 * Another call or an assistant pauses the sound until it gives it back. `onFailed` reports that it
 * will not come back, so a call never goes on in silence.
 */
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
  private var focusRequest: AudioFocusRequest? = null
  private var deviceCallback: AudioDeviceCallback? = null
  /** Something else has the sound: nothing is captured, and speech waits in the queue. */
  private val paused = AtomicBoolean(false)

  override fun definition() = ModuleDefinition {
    Name("RakazoLiveAudio")
    Events("onAudio", "onPlaybackDrained", "onFailed", "onMeetingBlock", "onMeetingLevel", "onMeetingError")

    AsyncFunction("startMeeting") { uri: String, sampleRate: Int ->
      synchronized(lock) {
        check(meeting == null && !running.get())
        meeting = MeetingCapture(uri, appContext.persistentFilesDirectory, sampleRate,
          { index -> sendEvent("onMeetingBlock", mapOf("uri" to uri, "index" to index)) },
          { sendEvent("onMeetingError", mapOf("uri" to uri)) },
          { level -> sendEvent("onMeetingLevel", mapOf("uri" to uri, "level" to level)) })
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
          takeAudioFocus(audioManager)
          followDevices(audioManager)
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
            if (read < 0) {
              if (running.get() && sessionCounter.get() == mySession) {
                sendEvent("onFailed", emptyMap<String, Any>())
              }
              break
            }
            if (read > 0 && running.get() && sessionCounter.get() == mySession) {
              val heard = !paused.get() && !mutedBefore && !muted.get() &&
                muteGeneration.get() == muteGenBefore
              // Empty when it is not for the bot: the call beats with the microphone, since timers
              // stop when the screen is off.
              val encoded = if (heard) Base64.encodeToString(buf, 0, read, Base64.NO_WRAP) else ""
              sendEvent("onAudio", mapOf("base64" to encoded))
            }
          }
        }

        playbackThread = thread(start = true, name = "RakazoLivePlayback") {
          playSpeech(track, mySession, sampleRate)
        }
      } catch (t: Throwable) {
        stopEngineLocked()
        throw t
      }
    }
  }

  private fun playSpeech(track: AudioTrack, mySession: Int, sampleRate: Int) {
    var leadMs = MIN_LEAD_MS
    var ranDryAt = 0L
    var hadGap = false
    var speaking = false
    var burstGen = playbackGeneration.get()
    while (running.get() && sessionCounter.get() == mySession) {
      val head = try {
        if (paused.get()) {
          Thread.sleep(50)
          continue
        }
        playQueue.poll(120, TimeUnit.MILLISECONDS)
      } catch (_: InterruptedException) {
        return
      }
      if (head == null) {
        if (!speaking) continue
        if (burstGen == playbackGeneration.get()) {
          if (ranDryAt == 0L) {
            waitForTrackDrain(track, mySession, burstGen)
            ranDryAt = SystemClock.elapsedRealtime()
          }
          // A gap in the network is not the end of the reply.
          if (SystemClock.elapsedRealtime() - ranDryAt < GAP_LIMIT_MS) continue
          if (running.get() && sessionCounter.get() == mySession && playQueue.isEmpty()) {
            sendEvent("onPlaybackDrained", emptyMap<String, Any>())
          }
        }
        if (!hadGap) leadMs = maxOf(leadMs - LEAD_RECOVERY_MS, MIN_LEAD_MS)
        hadGap = false
        speaking = false
        ranDryAt = 0L
        continue
      }
      val (gen, bytes) = head
      // Speech that comes after everything before it was heard. Holding the lead again leaves one
      // pause; without it every later chunk would leave a gap of its own.
      val late = speaking && gen == burstGen && hasPlayedAll(track)
      if (!speaking || late || gen != burstGen) {
        if (late) {
          leadMs = minOf(leadMs + LEAD_STEP_MS, MAX_LEAD_MS)
          hadGap = true
        }
        if (!holdLead(bytes.size, leadMs, sampleRate)) return
      }
      ranDryAt = 0L
      synchronized(playbackLock) {
        if (!running.get() || sessionCounter.get() != mySession || gen != playbackGeneration.get()) {
          return@synchronized
        }
        burstGen = gen
        speaking = true
        val written = track.write(bytes, 0, bytes.size)
        if (written > 0) writtenFrames.addAndGet((written / 2).toLong())
      }
    }
  }

  /** Waits until `leadMs` of speech is queued, or for that long when the reply is shorter. */
  private fun holdLead(firstBytes: Int, leadMs: Long, sampleRate: Int): Boolean {
    val leadBytes = leadMs * sampleRate * 2 / 1000
    val deadline = SystemClock.elapsedRealtime() + leadMs
    while (SystemClock.elapsedRealtime() < deadline) {
      if (firstBytes + playQueue.sumOf { it.second.size } >= leadBytes) return true
      try {
        Thread.sleep(10)
      } catch (_: InterruptedException) {
        return false
      }
    }
    return true
  }

  /** Phone calls and assistants take the sound for a while; another player takes it for good. */
  private fun takeAudioFocus(audioManager: AudioManager) {
    if (Build.VERSION.SDK_INT < 26) return
    val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()
      )
      .setOnAudioFocusChangeListener({ change ->
        when (change) {
          AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> setPaused(true)
          AudioManager.AUDIOFOCUS_GAIN -> {
            // The phone app leaves its own mode behind.
            audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
            chooseDevice(audioManager)
            setPaused(false)
          }
          AudioManager.AUDIOFOCUS_LOSS -> {
            setPaused(true)
            sendEvent("onFailed", emptyMap<String, Any>())
          }
        }
      }, Handler(Looper.getMainLooper()))
      .build()
    audioManager.requestAudioFocus(request)
    focusRequest = request
  }

  private fun setPaused(now: Boolean) {
    if (!running.get()) return
    paused.set(now)
    val track = audioTrack ?: return
    try {
      if (now) track.pause() else track.play()
    } catch (_: IllegalStateException) {
      // Track was already stopped during teardown.
    }
  }

  /** Follows headphones and cars as they come and go. */
  private fun followDevices(audioManager: AudioManager) {
    if (Build.VERSION.SDK_INT < 31) {
      @Suppress("DEPRECATION")
      audioManager.isSpeakerphoneOn = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        .none { it.type in HEADSET_TYPES }
      return
    }
    val callback = object : AudioDeviceCallback() {
      override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = chooseDevice(audioManager)
      override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = chooseDevice(audioManager)
    }
    // Registering reports the devices already there, which makes the first choice.
    audioManager.registerAudioDeviceCallback(callback, Handler(Looper.getMainLooper()))
    deviceCallback = callback
  }

  /** A headset or car when there is one, else the speaker: a call would default to the earpiece. */
  private fun chooseDevice(audioManager: AudioManager) {
    if (Build.VERSION.SDK_INT < 31) return
    val devices = audioManager.availableCommunicationDevices
    val device = devices.firstOrNull { it.type in HEADSET_TYPES }
      ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
      ?: return
    if (audioManager.communicationDevice?.id != device.id) audioManager.setCommunicationDevice(device)
  }

  private fun releaseRouting(audioManager: AudioManager) {
    deviceCallback?.let(audioManager::unregisterAudioDeviceCallback)
    deviceCallback = null
    if (Build.VERSION.SDK_INT >= 31) {
      audioManager.clearCommunicationDevice()
    } else {
      @Suppress("DEPRECATION")
      audioManager.isSpeakerphoneOn = false
    }
    if (Build.VERSION.SDK_INT >= 26) focusRequest?.let(audioManager::abandonAudioFocusRequest)
    focusRequest = null
  }

  private fun hasPlayedAll(track: AudioTrack): Boolean = try {
    (track.playbackHeadPosition.toLong() and 0xffffffffL) >= writtenFrames.get()
  } catch (_: IllegalStateException) {
    true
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
      if (hasPlayedAll(track)) return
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
        if (!paused.get()) track.play()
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
    paused.set(false)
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
      if (audioManager != null) {
        releaseRouting(audioManager)
        audioManager.mode = prev
      }
      previousAudioMode = null
    }
  }

  private companion object {
    val HEADSET_TYPES = setOf(
      AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
      AudioDeviceInfo.TYPE_BLE_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADSET,
      AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
      AudioDeviceInfo.TYPE_USB_HEADSET,
      AudioDeviceInfo.TYPE_HEARING_AID,
    )
  }
}
