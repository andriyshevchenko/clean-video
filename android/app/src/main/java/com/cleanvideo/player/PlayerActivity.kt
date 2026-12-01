package com.cleanvideo.player

import android.Manifest
import android.app.Activity
import android.app.PictureInPictureParams
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Rational
import android.view.View
import android.widget.TextView
import androidx.core.os.bundleOf
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import androidx.media3.ui.PlayerView
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.MoreExecutors
import java.util.concurrent.Executors

/**
 * Плеєр: жива трансляція (уже очищена на ноутбуці, із затримкою) або готове очищене відео.
 * Сам програвач - у PlaybackService, тож звук не зупиняється, коли екран вимкнено чи програма у фоні.
 * Раз на 3 с питаємо ноутбук, що з відео: зупинили, почали знову (нове джерело), помилка.
 */
class PlayerActivity : Activity() {
    companion object { const val EXTRA_PAGE = "page" }

    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var link: Link? = null
    private var future: ListenableFuture<MediaController>? = null
    private var controller: MediaController? = null
    private var info: Info? = null
    private var loadedGen: String? = null
    private var started = false
    private var offline = 0
    private var blocking: String? = null      // примітка поверх відео, поки грати нічого
    private var pip = false                    // у маленькому вікні; закрили його - зупиняємо
    private lateinit var view: PlayerView
    private lateinit var note: TextView
    private lateinit var title: TextView

    private val listener = object : Player.Listener {
        // перепідключається сам сервіс (і у фоні теж); тут лише підказка
        override fun onPlayerError(error: PlaybackException) { showNote(getString(R.string.reconnecting)) }
        override fun onIsPlayingChanged(isPlaying: Boolean) { if (isPlaying) showNote(null) }
        override fun onPlaybackStateChanged(state: Int) { if (state == Player.STATE_ENDED) updateLine() }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_player)
        view = findViewById(R.id.player)
        note = findViewById(R.id.note)
        title = findViewById(R.id.title)
        view.setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { v -> if (!isInPip()) title.visibility = v })
        link = Link.parse(intent.getStringExtra(EXTRA_PAGE)) ?: Link.last(this)?.first
        if (link == null) { finish(); return }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)   // керування зі сповіщення, коли екран вимкнено
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val l = Link.parse(intent.getStringExtra(EXTRA_PAGE)) ?: return    // з сповіщення - те саме, що грає
        if (l.page != link?.page) { link = l; loadedGen = null; info = null; poll() }
    }

    override fun onStart() {
        super.onStart()
        started = true
        val token = SessionToken(this, ComponentName(this, PlaybackService::class.java))
        val f = MediaController.Builder(this, token).buildAsync()
        future = f
        f.addListener({
            if (!started || future !== f) return@addListener
            val c = try { f.get() } catch (_: Exception) { return@addListener }
            controller = c
            view.player = c
            c.addListener(listener)
            // сервіс уже грає саме це (повернулись зі сповіщення) - не перезапускаємо
            loadedGen = c.currentMediaItem?.mediaId?.takeIf { it.isNotEmpty() && it.startsWith(link!!.id + "|") }
            poll()
        }, MoreExecutors.directExecutor())
    }

    override fun onStop() {
        started = false
        main.removeCallbacksAndMessages(null)
        controller?.let {
            it.removeListener(listener)
            // «Назад» чи закрите маленьке вікно - людина закінчила дивитися; «Додому» чи вимкнений екран - грає далі
            if (isFinishing || pip) { it.stop(); it.clearMediaItems() }
        }
        view.player = null
        future?.let { MediaController.releaseFuture(it) }
        future = null; controller = null
        super.onStop()
    }

    override fun onResume() { super.onResume(); pip = false }   // з маленького вікна повернулись на весь екран

    override fun onDestroy() { io.shutdownNow(); super.onDestroy() }

    // ---------------- маленьке вікно поверх інших програм
    private fun isInPip() = isInPictureInPictureMode
    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (Build.VERSION.SDK_INT >= 26 && controller?.isPlaying == true) {
            try { enterPictureInPictureMode(PictureInPictureParams.Builder().setAspectRatio(Rational(16, 9)).build()) } catch (_: Exception) { }
        }
    }
    override fun onPictureInPictureModeChanged(pip: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(pip, newConfig)
        if (pip) this.pip = true
        view.useController = !pip
        title.visibility = if (pip) View.GONE else View.VISIBLE
        if (pip) note.visibility = View.GONE else showNote(blocking)
    }

    // ---------------- ноутбук
    private fun poll() {
        val l = link ?: return
        if (!started) return
        main.removeCallbacksAndMessages(POLL)
        io.execute {
            val (a, ready) = try {
                val a = Laptop.info(l)
                a to (a is Answer.Ok && a.info.restream && a.info.hls != null && genOf(l, a.info) != loadedGen && Laptop.streamReady(l, a.info))
            } catch (_: Throwable) { Answer.Offline to false }
            main.post {
                if (!started || l !== link) return@post
                try { apply(l, a, ready) } finally { next() }   // опитування не зупиняється, хоч би що сталося
            }
        }
    }
    private val POLL = Any()
    private fun next() { main.postAtTime({ poll() }, POLL, android.os.SystemClock.uptimeMillis() + 3000) }

    private fun genOf(l: Link, i: Info) = l.id + "|" + i.gen

    private fun apply(l: Link, a: Answer, ready: Boolean) {
        val playing = controller?.isPlaying == true
        when (a) {
            is Answer.Offline -> { if (++offline >= 2 && !playing) showNote(getString(R.string.no_laptop)); return }
            is Answer.Expired -> { showNote(getString(R.string.expired)); return }
            is Answer.Gone -> { showNote(getString(R.string.gone)); return }
            is Answer.Ok -> offline = 0
        }
        val i = (a as Answer.Ok).info
        info = i
        Link.save(this, l, i.title)
        updateLine()
        val gen = genOf(l, i)
        if (!i.playable) {
            when {
                i.status == "error" -> showNote(getString(R.string.error_on_laptop, i.stage))
                i.restream -> showNote(if (i.live) getString(R.string.not_ready, i.delay ?: 30) else i.stage.ifBlank { getString(R.string.stopped) })
                else -> {   // це відео глушить сторінка в браузері
                    try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(l.page))) } catch (_: Exception) { }
                    finish()
                }
            }
            return
        }
        if (gen == loadedGen) return
        if (i.restream && !ready) {
            if (i.live) showNote(getString(R.string.not_ready, i.delay ?: 30))
            else if (!playing) showNote(i.stage.ifBlank { getString(R.string.stopped) })
            return
        }
        load(l, i, gen)
    }

    private fun load(l: Link, i: Info, gen: String) {
        val c = controller ?: return
        val hls = i.restream
        val uri = l.abs(if (hls) i.hls!! else i.video!!)
        val item = MediaItem.Builder()
            .setMediaId(gen)
            .setRequestMetadata(MediaItem.RequestMetadata.Builder().setMediaUri(Uri.parse(uri))
                .setExtras(if (hls) bundleOf("mime" to MimeTypes.APPLICATION_M3U8) else null).build())
            .setMediaMetadata(MediaMetadata.Builder().setTitle(i.title).setArtist("Clean Video").build())
            .build()
        c.setMediaItem(item)
        c.prepare()
        c.play()
        loadedGen = gen
        showNote(null)
    }

    // рядок під назвою: затримка трансляції або що сталося на ноутбуці
    private fun updateLine() {
        val i = info ?: return
        val line = when {
            i.status == "error" -> getString(R.string.error_on_laptop, i.stage)
            i.restream && (i.live || i.active) -> getString(R.string.delay, i.delay ?: 30)
            i.restream -> i.stage.ifBlank { getString(R.string.stopped) }
            else -> getString(R.string.clean_file)
        }
        title.text = if (i.title.isBlank()) line else i.title + "\n" + line
    }

    private fun showNote(text: String?) {
        blocking = text
        note.text = text ?: ""
        note.visibility = if (text == null || isInPip()) View.GONE else View.VISIBLE
    }
}
