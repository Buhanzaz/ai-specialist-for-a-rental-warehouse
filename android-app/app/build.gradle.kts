import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

// Встроенные параметры домашнего ПК. Файл создаётся вне git вместе с токеном
// из notification-hub и передаётся в BuildConfig при сборке APK. Без файла
// приложение остаётся с ручной настройкой. Для отдельной проверки можно
// передать -PnotifyDefaultsFile=<путь>.
val builtInDefaults = Properties().apply {
    val candidate = rootProject.file(
        providers.gradleProperty("notifyDefaultsFile").orElse("../.runtime/android-client.properties").get(),
    )
    if (candidate.isFile) candidate.inputStream().use { load(it) }
}

fun javaStringLiteral(value: String): String = buildString {
    append('"')
    for (char in value) {
        when (char) {
            '\\' -> append("\\\\")
            '"' -> append("\\\"")
            '\n' -> append("\\n")
            '\r' -> append("\\r")
            '\t' -> append("\\t")
            else -> if (char.code < 0x20) append(String.format("\\u%04x", char.code)) else append(char)
        }
    }
    append('"')
}

android {
    namespace = "ru.rental.notifications"
    compileSdk = 37
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "ru.rental.notifications"
        minSdk = 28
        targetSdk = 37
        versionCode = 1
        versionName = "1.0.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        buildConfigField("String", "DEFAULT_HUB_HOST", javaStringLiteral(builtInDefaults.getProperty("host", "").trim()))
        buildConfigField("int", "DEFAULT_HUB_PORT", ((builtInDefaults.getProperty("port", "8787").trim().toIntOrNull() ?: 8787)).toString())
        buildConfigField("String", "DEFAULT_HUB_TOKEN", javaStringLiteral(builtInDefaults.getProperty("token", "").trim()))
    }

    signingConfigs {
        getByName("debug") {
            // Локальный debug-ключ проекта: стандартный ~/.android/debug.keystore может
            // быть недоступен для записи под sandbox/ограниченным профилем Windows.
            storeFile = rootProject.file("keystore/debug.keystore")
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("debug")
        }
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }

    testOptions {
        unitTests {
            isReturnDefaultValues = true
        }
    }

    lint {
        abortOnError = true
        checkReleaseBuilds = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
        freeCompilerArgs.add("-opt-in=androidx.compose.material3.ExperimentalMaterial3Api")
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2026.06.00")
    implementation(composeBom)
    androidTestImplementation(composeBom)

    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.activity:activity-compose:1.12.4")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.10.0")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.10.0")

    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material:material-icons-core:1.7.8")
    implementation("androidx.compose.material3:material3")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.1")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")

    androidTestImplementation("androidx.test.ext:junit:1.1.5")
    androidTestImplementation("androidx.test:runner:1.5.0")
    androidTestImplementation("androidx.test:core:1.5.0")
}
