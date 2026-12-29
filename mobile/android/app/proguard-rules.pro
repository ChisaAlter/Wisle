# Keep WebRTC native bindings and kotlinx.serialization metadata.
-keep class org.webrtc.** { *; }
-keep class ai.deepseek.harness.mobile.remote.** { *; }
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.SerializationKt
-keep,includedescriptorclasses class ai.deepseek.harness.mobile.**$$serializer { *; }
-keepclassmembers class ai.deepseek.harness.mobile.** {
    *** Companion;
}
-keepclasseswithmembers class ai.deepseek.harness.mobile.** {
    kotlinx.serialization.KSerializer serializer(...);
}
