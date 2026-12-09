# Android native regressions

From the repository root:

```sh
apps/mobile/modules/oni-agent-notifications/tests/run-android.sh
```

Requires JDK 21+ (`JAVA_HOME`, needed by Robolectric 4.18's Android 16 runtime) and Gradle on
`PATH`. Tested with JDK 21 and Gradle 9.4.1. To use another installed Gradle or a wrapper, set
`GRADLE=/absolute/path/to/gradle` before the command. The runner resolves its own location, so it
also works from other directories. Gradle test options are forwarded, for example
`--tests '*AgentNotificationsTest' --rerun-tasks`.

This standalone JVM build compiles all of the module's real Android Kotlin sources (including
`OniAgentNotificationsModule.kt`) and its `android/src/test` Robolectric suite with Kotlin K2
(`-jvm-target 17`), then runs the JUnit tests under Robolectric 4.18 across SDKs 24, 25, 26, 33,
and 36. Pinned Maven dependencies supply Kotlin, Robolectric, Android API 36, and real AndroidX
classes (`core`, `lifecycle-process`, `lifecycle-runtime-android`). The first run requires access
to Maven Central and Google Maven; Gradle caches Robolectric's runtime SDK jars so the tests run
offline. No local Android SDK, Expo prebuild, device, or pre-extracted jars are needed. Generated
files stay in ignored `build/` and `.gradle/` directories; the HTML report is
`build/reports/tests/test/index.html`.

The five stub files under `stubs/` replace only the aapt2-generated `R` class, Firebase
`RemoteMessage` / `ExpoFirebaseMessagingService`, and Expo's `AppContext` / `Module` DSL (keeping
`ObjectDefinitionBuilder`'s `Function` overloads so Kotlin K2 catches DSL inference bugs). These
stubs are exclusive to this standalone build and must not be added to the production Android source
set.
