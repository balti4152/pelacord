package com.pelacord.mobile

import android.os.Handler
import android.os.Looper
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.net.URLEncoder
import java.util.UUID

/**
 * La malla: un WebSocket a `/mesh` del servidor, el mismo protocolo que electron/main.cjs.
 *
 * Cada paquete lleva `from` (este dispositivo), `type` y un `msgId` único (el servidor y las PCs
 * descartan los repetidos). `hello` presenta la conexión; el resto se reenvía a todos, o sólo a
 * `to` si viene.
 *
 * Todo lo que llega se entrega en el hilo principal.
 */
class Mesh(
    private val token: String,
    private val peerId: String,
    private val name: String,
    private val onPacket: (JSONObject) -> Unit,
    private val onConnected: (Boolean) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private var socket: WebSocket? = null
    private var open = false
    private var closed = false
    private var delay = 1000L
    private var generation = 0

    val connected get() = open

    fun start() {
        closed = false
        connect()
    }

    fun stop() {
        closed = true
        generation += 1
        main.removeCallbacksAndMessages(null)
        socket?.close(1000, "chau")
        socket = null
        setOpen(false)
    }

    /** Si la conexión se cayó (por ejemplo al volver de segundo plano) se reintenta ya. */
    fun poke() {
        if (closed || socket != null) return
        main.removeCallbacksAndMessages(null)
        delay = 1000
        connect()
    }

    fun send(type: String, payload: Any?, to: String? = null): Boolean {
        val packet = JSONObject().put("type", type).put("from", peerId).put("msgId", UUID.randomUUID().toString())
        if (to != null) packet.put("to", to)
        if (payload != null) packet.put("payload", payload)
        return open && socket?.send(packet.toString()) == true
    }

    private fun setOpen(value: Boolean) {
        if (open == value) return
        open = value
        onConnected(value)
    }

    private fun connect() {
        if (closed) return
        val mine = ++generation
        val url = "${SERVER_URL.replaceFirst("http", "ws")}/mesh?token=${URLEncoder.encode(token, "UTF-8")}"
        socket = http.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                webSocket.send(JSONObject().put("type", "hello").put("from", peerId).put("name", name).toString())
                main.post {
                    if (mine != generation) return@post
                    delay = 1000
                    setOpen(true)
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val packet = runCatching { JSONObject(text) }.getOrNull() ?: return
                main.post { if (mine == generation) onPacket(packet) }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = lost(mine)

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = lost(mine)
        })
    }

    private fun lost(mine: Int) {
        main.post {
            if (mine != generation) return@post
            socket = null
            setOpen(false)
            if (closed) return@post
            main.postDelayed({ if (mine == generation) connect() }, delay)
            delay = (delay * 2).coerceAtMost(15000)
        }
    }
}
