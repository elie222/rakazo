package com.rakazo.tinyasr

internal object TinyAsrJni {
  val isAvailable: Boolean = try {
    System.loadLibrary("tinyasr_jni")
    true
  } catch (_: UnsatisfiedLinkError) {
    false
  }

  @JvmStatic external fun nativeLoadFile(asrPath: String, vadPath: String, threads: Int): Long
  @JvmStatic external fun nativeFreeModel(handle: Long)
  @JvmStatic external fun nativeSessionNew(modelHandle: Long, lang: String): Long
  @JvmStatic external fun nativeSessionPush(sessionHandle: Long, pcm: FloatArray, length: Int): String?
  @JvmStatic external fun nativeSessionFinish(sessionHandle: Long): String?
  @JvmStatic external fun nativeSessionFree(sessionHandle: Long)
}
