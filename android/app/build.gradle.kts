plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// версія - та сама, що в програмі для ноутбука (CI передає -PappVersion=0.6.0)
val appVersion = (findProperty("appVersion") as String?) ?: "0.0.1"
val parts = appVersion.split(".").map { it.toIntOrNull() ?: 0 } + listOf(0, 0, 0)

android {
    namespace = "com.cleanvideo.player"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.cleanvideo.player"
        minSdk = 24
        targetSdk = 36
        versionCode = parts[0] * 10000 + parts[1] * 100 + parts[2]
        versionName = appVersion
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures { buildConfig = false }
    androidResources { localeFilters += listOf("en", "uk", "ru") }   // лише мови програми
    lint { abortOnError = true; checkReleaseBuilds = true }
}

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }

dependencies {
    val media3 = "1.11.1"
    implementation("androidx.media3:media3-exoplayer:$media3")
    implementation("androidx.media3:media3-exoplayer-hls:$media3")
    implementation("androidx.media3:media3-ui:$media3")
    implementation("androidx.media3:media3-session:$media3")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("com.google.android.gms:play-services-code-scanner:16.1.0")
}
