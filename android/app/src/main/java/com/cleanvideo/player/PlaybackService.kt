package com.cleanvideo.player

import android.app.PendingIntent
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

/** Програвач живе в сервісі: грає з вимкненим екраном і у фоні, керування - зі сповіщення й навушників */
class PlaybackService : MediaSessionService() {
    private var session: MediaSession? = null
    private val main = Handler(Looper.getMainLooper())
    private var retryMs = 2000L

    // Wi-Fi пропав, ноутбук почав трансляцію заново, плеєр відстав від «живого» вікна - підключаємось знову,
    // і з вимкненим екраном теж (тому це тут, а не в екрані плеєра). Пауза між спробами росте до 15 с.
    private val recover = object : Player.Listener {
        override fun onPlayerError(error: PlaybackException) {
            val p = session?.player ?: return
            main.removeCallbacksAndMessages(null)
            main.postDelayed({
                if (p.mediaItemCount == 0) return@postDelayed
                if (p.isCurrentMediaItemLive || p.currentMediaItem?.requestMetadata?.extras?.getString("mime") != null) p.seekToDefaultPosition()
                p.prepare(); p.play()
            }, retryMs)
            retryMs = (retryMs * 2).coerceAtMost(15000L)
        }
        override fun onIsPlayingChanged(isPlaying: Boolean) { if (isPlaying) retryMs = 2000L }
    }

    override fun onCreate() {
        super.onCreate()
        val player = ExoPlayer.Builder(this)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true)
            .setHandleAudioBecomingNoisy(true)       // навушники висмикнули - пауза
            .setWakeMode(C.WAKE_MODE_NETWORK)        // Wi-Fi не засинає з вимкненим екраном
            .build()
        player.addListener(recover)
        val open = PendingIntent.getActivity(this, 0,
            Intent(this, PlayerActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        session = MediaSession.Builder(this, player)
            .setSessionActivity(open)
            .setCallback(object : MediaSession.Callback {
                // адреса з контролера приходить у requestMetadata (сам MediaItem передається без неї)
                override fun onAddMediaItems(s: MediaSession, c: MediaSession.ControllerInfo, items: MutableList<MediaItem>): ListenableFuture<MutableList<MediaItem>> =
                    Futures.immediateFuture(items.map { m ->
                        val b = m.buildUpon().setUri(m.requestMetadata.mediaUri)
                        // ознака «трансляція» лишається в самому MediaItem - для перепідключення
                        m.requestMetadata.extras?.getString("mime")?.let { b.setMimeType(it) }
                        b.build()
                    }.toMutableList())
            })
            .build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

    // програму змахнули зі списку останніх - людина закінчила дивитися
    override fun onTaskRemoved(rootIntent: Intent?) {
        session?.player?.let { it.stop(); it.clearMediaItems() }
        stopSelf()
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        session?.run { player.release(); release() }
        session = null
        super.onDestroy()
    }
}
