package com.cleanvideo.player

import android.content.Context
import android.net.Uri
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** Сторінка програми на ноутбуці: http://<адреса>:<порт>/w/<id>?k=<токен> */
data class Link(val page: String, val base: String, val id: String, val key: String) {
    val api: String get() = "$base/api/${Uri.encode(id)}?k=${Uri.encode(key)}"
    fun abs(path: String): String = if (path.startsWith("http")) path else base + path

    companion object {
        fun parse(raw: String?): Link? {
            val s = raw?.trim() ?: return null
            val u = try { Uri.parse(s) } catch (_: Exception) { return null }
            // з телефонної сторінки: cleanvideo://open?u=<адреса сторінки>
            if (u.scheme == "cleanvideo") return parse(u.getQueryParameter("u"))
            if (u.scheme != "http" && u.scheme != "https") return null
            val host = u.host ?: return null
            val seg = u.pathSegments
            if (seg.size != 2 || seg[0] != "w") return null
            val key = u.getQueryParameter("k") ?: return null
            if (seg[1].isBlank() || key.isBlank()) return null
            val port = if (u.port > 0) ":${u.port}" else ""
            return Link(s, "${u.scheme}://$host$port", seg[1], key)
        }

        private const val PREFS = "cv"
        fun save(ctx: Context, link: Link, title: String?) {
            ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString("last", link.page).putString("lastTitle", title ?: "").apply()
        }
        fun last(ctx: Context): Pair<Link, String>? {
            val p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val l = parse(p.getString("last", null)) ?: return null
            return l to (p.getString("lastTitle", "") ?: "")
        }
    }
}

/** Відповідь /api: що зараз відбувається з відео на ноутбуці */
data class Info(
    val title: String,
    val status: String,
    val stage: String,
    val live: Boolean,
    val active: Boolean,
    val clean: Boolean,
    val hls: String?,
    val video: String?,
    val gen: String,
    val delay: Int?,      // є лише для живої трансляції
) {
    val restream: Boolean get() = delay != null
    /** програма може це грати сама; інакше - у браузері, де сторінка глушить мати */
    val playable: Boolean get() = (restream && hls != null) || (clean && video != null)
}

sealed class Answer {
    data class Ok(val info: Info) : Answer()
    object Expired : Answer()
    object Gone : Answer()
    object Offline : Answer()
}

object Laptop {
    private fun get(url: String): Pair<Int, String> {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 4000; c.readTimeout = 6000; c.useCaches = false
        c.setRequestProperty("User-Agent", "CleanVideoPlayer")
        try {
            val code = c.responseCode
            val body = (if (code < 400) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            return code to body
        } finally { c.disconnect() }
    }

    fun info(link: Link): Answer = try {
        val (code, body) = get(link.api)
        when (code) {
            200 -> {
                val o = JSONObject(body)
                val rs = o.optJSONObject("restream")
                Answer.Ok(Info(
                    title = o.optString("title", ""),
                    status = o.optString("status", ""),
                    stage = o.optString("stage", ""),
                    live = o.optBoolean("live"), active = o.optBoolean("active"), clean = o.optBoolean("clean"),
                    hls = o.optString("hls").takeIf { !o.isNull("hls") && it.isNotEmpty() },
                    video = o.optString("video").takeIf { !o.isNull("video") && it.isNotEmpty() },
                    gen = o.optString("gen", ""),
                    delay = rs?.optInt("delay", 30),
                ))
            }
            403 -> Answer.Expired
            404 -> Answer.Gone
            else -> Answer.Offline
        }
    } catch (_: IOException) { Answer.Offline } catch (_: org.json.JSONException) { Answer.Offline }

    /** чи вже є очищені шматки трансляції (інакше плеєру нічого грати) */
    fun streamReady(link: Link, info: Info): Boolean = try {
        val (code, body) = get(link.abs(info.hls!!.replace("master.m3u8", "video.m3u8")))
        code == 200 && (Regex("#EXTINF").findAll(body).count() >= 4 || body.contains("#EXT-X-ENDLIST"))
    } catch (_: IOException) { false }
}
