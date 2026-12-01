package com.cleanvideo.player

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import java.util.concurrent.Executors

/** Головний екран: QR-код з ноутбука → плеєр (трансляція, очищене відео) або браузер (усе інше) */
class MainActivity : Activity() {
    private val io = Executors.newSingleThreadExecutor()
    private lateinit var status: TextView
    private var busy = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        status = findViewById(R.id.status)
        findViewById<Button>(R.id.scan).setOnClickListener { scan() }
        val url = findViewById<EditText>(R.id.url)
        findViewById<Button>(R.id.open).setOnClickListener { open(url.text.toString()) }
        url.setOnEditorActionListener { _, action, ev ->
            if (action == EditorInfo.IME_ACTION_GO || ev?.keyCode == KeyEvent.KEYCODE_ENTER) { open(url.text.toString()); true } else false
        }
        if (savedInstanceState == null) intent?.data?.let { open(it.toString()) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        intent.data?.let { open(it.toString()) }
    }

    override fun onResume() {
        super.onResume()
        val last = findViewById<Button>(R.id.last)
        val l = Link.last(this)
        if (l == null) { last.visibility = View.GONE; return }
        last.text = getString(R.string.last, l.second.ifBlank { l.first.base })
        last.visibility = View.VISIBLE
        last.setOnClickListener { open(l.first.page) }
    }

    override fun onDestroy() { io.shutdownNow(); super.onDestroy() }

    private fun scan() {
        val opts = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).enableAutoZoom().build()
        GmsBarcodeScanning.getClient(this, opts).startScan()
            .addOnSuccessListener { open(it.rawValue ?: "") }
            .addOnFailureListener { status.text = getString(R.string.scanner_failed) }
    }

    private fun open(raw: String) {
        val link = Link.parse(raw)
        if (link == null) { status.text = getString(R.string.bad_link); return }
        if (busy) return
        busy = true
        status.text = getString(R.string.connecting)
        io.execute {
            val a = Laptop.info(link)
            runOnUiThread {
                busy = false
                if (isFinishing || isDestroyed) return@runOnUiThread
                when (a) {
                    is Answer.Expired -> status.text = getString(R.string.expired)
                    is Answer.Gone -> status.text = getString(R.string.gone)
                    is Answer.Offline -> status.text = getString(R.string.no_laptop)
                    is Answer.Ok -> {
                        Link.save(this, link, a.info.title)
                        status.text = ""
                        // трансляцію і готове очищене відео грає програма; решту - сторінка в браузері,
                        // яка сама глушить мати по ходу (позначка, щоб сторінка не відсилала назад сюди)
                        if (a.info.restream || a.info.playable) {
                            startActivity(Intent(this, PlayerActivity::class.java).putExtra(PlayerActivity.EXTRA_PAGE, link.page))
                        } else {
                            status.text = getString(R.string.browser)
                            try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link.page))) } catch (_: Exception) { }
                        }
                    }
                }
            }
        }
    }
}
