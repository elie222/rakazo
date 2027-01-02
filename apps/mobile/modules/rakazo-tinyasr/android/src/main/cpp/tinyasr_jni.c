#include <jni.h>
#include <stdint.h>
#include <time.h>
#include "tinyasr.h"

static double monotonic_seconds(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec + (double)ts.tv_nsec * 1e-9;
}

JNIEXPORT jlong JNICALL
Java_com_rakazo_tinyasr_TinyAsrJni_nativeLoadFile(
    JNIEnv *env, jclass cls, jstring asrPath, jstring vadPath, jint threads) {
  (void)cls;
  const char *cAsr = (*env)->GetStringUTFChars(env, asrPath, NULL);
  const char *cVad = (*env)->GetStringUTFChars(env, vadPath, NULL);
  char err[512] = {0};
  tinyasr_models *models = tinyasr_load_file(cAsr, cVad, err, sizeof(err));
  (*env)->ReleaseStringUTFChars(env, asrPath, cAsr);
  (*env)->ReleaseStringUTFChars(env, vadPath, cVad);
  if (models != NULL && threads > 1) {
    tinyasr_set_threads(models, (uint32_t)threads);
  }
  return (jlong)(intptr_t)models;
}

JNIEXPORT void JNICALL
Java_com_rakazo_tinyasr_TinyAsrJni_nativeFreeModel(JNIEnv *env, jclass cls, jlong handle) {
  (void)env;
  (void)cls;
  tinyasr_free((tinyasr_models *)(intptr_t)handle);
}

JNIEXPORT jlong JNICALL
Java_com_rakazo_tinyasr_TinyAsrJni_nativeSessionNew(
    JNIEnv *env, jclass cls, jlong modelHandle, jstring lang) {
  (void)cls;
  const char *cLang = (*env)->GetStringUTFChars(env, lang, NULL);
  char err[512] = {0};
  tinyasr_session *session = tinyasr_session_new(
      (const tinyasr_models *)(intptr_t)modelHandle,
      cLang,
      monotonic_seconds,
      4,
      0,
      err,
      sizeof(err));
  (*env)->ReleaseStringUTFChars(env, lang, cLang);
  return (jlong)(intptr_t)session;
}

JNIEXPORT jstring JNICALL
Java_com_rakazo_tinyasr_TinyAsrJni_nativeSessionPush(
    JNIEnv *env, jclass cls, jlong sessionHandle, jfloatArray pcm, jint length) {
  (void)cls;
  jfloat *samples = (*env)->GetFloatArrayElements(env, pcm, NULL);
  if (samples == NULL) return NULL;
  const char *json = tinyasr_session_push(
      (tinyasr_session *)(intptr_t)sessionHandle, samples, (size_t)length);
  (*env)->ReleaseFloatArrayElements(env, pcm, samples, JNI_ABORT);
  return json ? (*env)->NewStringUTF(env, json) : NULL;
}

JNIEXPORT jstring JNICALL
Java_com_rakazo_tinyasr_TinyAsrJni_nativeSessionFinish(
    JNIEnv *env, jclass cls, jlong sessionHandle) {
  (void)cls;
  const char *json = tinyasr_session_finish((tinyasr_session *)(intptr_t)sessionHandle);
  return json ? (*env)->NewStringUTF(env, json) : NULL;
}

JNIEXPORT void JNICALL
Java_com_rakazo_tinyasr_TinyAsrJni_nativeSessionFree(JNIEnv *env, jclass cls, jlong sessionHandle) {
  (void)env;
  (void)cls;
  tinyasr_session_free((tinyasr_session *)(intptr_t)sessionHandle);
}
