# libwebrtc llama a Java por JNI: no se puede renombrar ni sacar nada.
-keep class org.webrtc.** { *; }
-keep class livekit.org.webrtc.** { *; }
-dontwarn org.webrtc.**
-dontwarn okhttp3.internal.platform.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
# Las versiones nuevas de libwebrtc registran su JNI con jni_zero (se busca por nombre).
-keep class org.jni_zero.** { *; }
-dontwarn org.jni_zero.**
