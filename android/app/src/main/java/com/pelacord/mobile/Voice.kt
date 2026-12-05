package com.pelacord.mobile

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.RtpSender
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.UUID
import java.util.concurrent.Executors
import kotlin.coroutines.resume

private const val TAG = "pelacord-voz"

/** Lo que la interfaz necesita de cada conexión de la llamada. */
data class RemoteMedia(val peerId: String, val state: String, val video: VideoTrack?, val hasScreenAudio: Boolean)

/**
 * La llamada: una malla WebRTC con perfect negotiation, el mismo protocolo que VoiceMesh en
 * src/lib/media.ts (señales `ready`, `offer`, `answer`, `candidate` y `reset`, con `room`,
 * `fromSession` y `toSession`).
 *
 * El celular sólo manda su micrófono. De cada PC recibe hasta tres pistas: la voz, la pantalla y
 * el sonido de la pantalla. La pantalla y su sonido comparten stream: el audio que viene en el
 * mismo stream que un video es el sonido de la transmisión, no la voz.
 *
 * Todo el estado vive en un solo hilo (`worker`); la interfaz recibe copias.
 */
class Voice(context: Context, private val signal: (to: String, payload: JSONObject) -> Unit, private val onChange: () -> Unit) {
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "pelacord-voz") }
    private val scope = CoroutineScope(SupervisorJob() + worker.asCoroutineDispatcher())
    private val main = Handler(Looper.getMainLooper())

    val egl: EglBase = EglBase.create()
    private val factory: PeerConnectionFactory
    private val adm: JavaAudioDeviceModule

    private var localTrack: AudioTrack? = null
    private var localSource: org.webrtc.AudioSource? = null
    private val localStreamId = UUID.randomUUID().toString()

    private var myId = ""
    private var room: String? = null
    private var mySession: String? = null
    private var iceServers: List<PeerConnection.IceServer> = emptyList()
    var iceProvider: (suspend () -> JSONArray)? = null

    private inner class Peer(val id: String, val pc: PeerConnection) {
        var makingOffer = false
        var remoteReady = false
        var signallingReady = false
        val pendingCandidates = mutableListOf<IceCandidate>()
        var voiceSender: RtpSender? = null
        var state = PeerConnection.PeerConnectionState.NEW
        var badSince = System.currentTimeMillis()
        /** Pistas de audio que llegaron, con el id del stream en el que vinieron. */
        val audios = mutableMapOf<String, Pair<AudioTrack, String>>()
        var video: VideoTrack? = null
        var videoStream: String? = null
    }

    private val peers = mutableMapOf<String, Peer>()
    private var peerSessions = mapOf<String, String?>()
    private val desired = mutableSetOf<String>()
    private val locks = mutableMapOf<String, Mutex>()
    private val rebuilds = mutableMapOf<String, Int>()
    private val rebuildAt = mutableMapOf<String, Long>()
    private var watchdog: Runnable? = null

    var muted = false
        private set
    var deafened = false
        private set
    var screenAudioVolume = 1.0
        private set

    init {
        PeerConnectionFactory.initialize(
            PeerConnectionFactory.InitializationOptions.builder(context.applicationContext).createInitializationOptions(),
        )
        // El eco y el ruido los saca el hardware del celular cuando lo tiene (si no, libwebrtc).
        adm = JavaAudioDeviceModule.builder(context.applicationContext)
            .setUseHardwareAcousticEchoCanceler(true)
            .setUseHardwareNoiseSuppressor(true)
            .createAudioDeviceModule()
        factory = PeerConnectionFactory.builder()
            .setAudioDeviceModule(adm)
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
            .createPeerConnectionFactory()
    }

    private fun changed() = main.post(onChange)

    // ---------- Lo que pide la interfaz ----------

    fun remotes(): List<RemoteMedia> = runOnWorker {
        peers.values.map { peer ->
            RemoteMedia(
                peerId = peer.id,
                state = peer.state.name.lowercase(),
                video = peer.video,
                hasScreenAudio = peer.audios.values.any { (_, stream) -> stream == peer.videoStream },
            )
        }
    }

    fun mute(value: Boolean) = scope.launch {
        muted = value
        localTrack?.setEnabled(!value)
        changed()
    }

    fun deafen(value: Boolean) = scope.launch {
        deafened = value
        applyVolumes()
        changed()
    }

    fun setScreenAudioVolume(value: Double) = scope.launch {
        screenAudioVolume = value.coerceIn(0.0, 1.0)
        applyVolumes()
        changed()
    }

    /**
     * Entra, cambia de canal o sale (channelId null). `participants`: los demás del canal con su
     * voiceSession. Igual que VoiceMesh.setRoom.
     */
    fun setRoom(myId: String, channelId: String?, session: String?, participants: Map<String, String?>) = scope.launch {
        if (channelId == null) {
            if (room != null) stopNow()
            return@launch
        }
        this@Voice.myId = myId
        if (room != channelId || mySession != session) {
            for (id in desired.toList()) disconnect(id)
            room = channelId
            mySession = session
            startNow()
        }
        val next = participants.filterKeys { it != myId }
        for (id in desired.toList()) {
            if (!next.containsKey(id) || next[id] != peerSessions[id]) disconnect(id)
        }
        peerSessions = next
        for (id in next.keys) if (id !in desired) connect(id)
        changed()
    }

    fun onSignal(from: String, payload: JSONObject) {
        scope.launch {
            val lock = locks.getOrPut(from) { Mutex() }
            lock.withLock {
                try {
                    applySignal(from, payload)
                } catch (error: Exception) {
                    Log.w(TAG, "señal descartada de $from: $error")
                }
            }
        }
    }

    fun release() {
        scope.launch {
            stopNow()
            factory.dispose()
            adm.release()
            egl.release()
        }
    }

    // ---------- Adentro ----------

    private fun <T> runOnWorker(block: () -> T): T = worker.submit(block).get()

    private suspend fun startNow() {
        if (iceServers.isEmpty()) {
            iceServers = runCatching { parseIce(iceProvider?.invoke() ?: JSONArray()) }.getOrDefault(emptyList())
            // Igual que la PC (FALLBACK_ICE en media.ts): sin TURN del servidor, al menos STUN.
            if (iceServers.isEmpty()) iceServers = listOf(PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer())
        }
        if (localTrack == null) {
            val constraints = MediaConstraints().apply {
                mandatory.add(MediaConstraints.KeyValuePair("googEchoCancellation", "true"))
                mandatory.add(MediaConstraints.KeyValuePair("googNoiseSuppression", "true"))
                mandatory.add(MediaConstraints.KeyValuePair("googAutoGainControl", "true"))
                mandatory.add(MediaConstraints.KeyValuePair("googHighpassFilter", "true"))
            }
            localSource = factory.createAudioSource(constraints)
            localTrack = factory.createAudioTrack("voice-${UUID.randomUUID()}", localSource).also { it.setEnabled(!muted) }
        }
        startWatchdog()
    }

    private fun stopNow() {
        room = null
        mySession = null
        peerSessions = emptyMap()
        desired.clear()
        locks.clear()
        rebuilds.clear()
        rebuildAt.clear()
        stopWatchdog()
        for (peer in peers.values) peer.pc.dispose()
        peers.clear()
        localTrack?.dispose()
        localTrack = null
        localSource?.dispose()
        localSource = null
        // Las credenciales de TURN vencen: la próxima llamada pide nuevas.
        iceServers = emptyList()
        changed()
    }

    private fun parseIce(list: JSONArray): List<PeerConnection.IceServer> {
        val result = mutableListOf<PeerConnection.IceServer>()
        for (i in 0 until list.length()) {
            val entry = list.optJSONObject(i) ?: continue
            val urls = entry.opt("urls").let { value ->
                when (value) {
                    is JSONArray -> (0 until value.length()).map { value.getString(it) }
                    is String -> listOf(value)
                    else -> emptyList()
                }
            }
            if (urls.isEmpty()) continue
            val builder = PeerConnection.IceServer.builder(urls)
            if (entry.has("username")) builder.setUsername(entry.getString("username"))
            if (entry.has("credential")) builder.setPassword(entry.getString("credential"))
            result += builder.createIceServer()
        }
        return result
    }

    private fun send(to: String, payload: JSONObject) {
        room?.let { payload.put("room", it) }
        mySession?.let { payload.put("fromSession", it) }
        peerSessions[to]?.let { payload.put("toSession", it) }
        signal(to, payload)
    }

    private fun sdpJson(description: SessionDescription) =
        JSONObject().put("type", description.type.canonicalForm()).put("sdp", description.description)

    private suspend fun connect(id: String) {
        if (id == myId) return
        desired += id
        openPeer(id)
    }

    private fun disconnect(id: String) {
        desired -= id
        locks.remove(id)
        rebuilds.remove(id)
        rebuildAt.remove(id)
        drop(id)
    }

    private fun drop(id: String) {
        val peer = peers.remove(id) ?: return
        peer.pc.dispose()
        changed()
    }

    private suspend fun openPeer(id: String) {
        val peer = peerFor(id) ?: return
        if (peerSessions[id] != null && peers[id] === peer) send(id, JSONObject().put("kind", "ready"))
    }

    private fun peerFor(id: String): Peer? {
        peers[id]?.let { return it }
        val config = PeerConnection.RTCConfiguration(iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }
        var holder: Peer? = null
        val pc = factory.createPeerConnection(config, object : PeerConnection.Observer {
            override fun onIceCandidate(candidate: IceCandidate) {
                scope.launch {
                    val peer = holder ?: return@launch
                    if (peers[id] !== peer) return@launch
                    send(id, JSONObject().put("kind", "candidate").put("candidate", JSONObject()
                        .put("candidate", candidate.sdp).put("sdpMid", candidate.sdpMid).put("sdpMLineIndex", candidate.sdpMLineIndex)))
                }
            }

            override fun onRenegotiationNeeded() {
                scope.launch { holder?.let { sendOffer(it) } }
            }

            override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) {
                scope.launch { holder?.let { onTrack(it, receiver.track(), streams.firstOrNull()?.id) } }
            }

            override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
                scope.launch {
                    val peer = holder ?: return@launch
                    if (peers[id] !== peer) return@launch
                    Log.i(TAG, "$id conexión: $newState")
                    val wasBad = peer.state != PeerConnection.PeerConnectionState.CONNECTED
                    peer.state = newState
                    if (newState == PeerConnection.PeerConnectionState.CONNECTED) {
                        rebuilds.remove(id)
                        rebuildAt.remove(id)
                    } else if (!wasBad || newState == PeerConnection.PeerConnectionState.NEW) {
                        peer.badSince = System.currentTimeMillis()
                    }
                    // Primero se intenta reiniciar el ICE; si no alcanza, el vigilante rearma la conexión.
                    if (newState == PeerConnection.PeerConnectionState.FAILED) peer.pc.restartIce()
                    changed()
                }
            }

            override fun onSignalingChange(state: PeerConnection.SignalingState) {}
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {}
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {}
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}
            override fun onAddStream(stream: MediaStream) {}
            override fun onRemoveStream(stream: MediaStream) {}
            override fun onDataChannel(channel: DataChannel) {}
        }) ?: return null
        val peer = Peer(id, pc)
        holder = peer
        peers[id] = peer
        // La voz va en su propio stream (la pantalla de la PC viene en otro).
        localTrack?.let { peer.voiceSender = pc.addTrack(it, listOf(localStreamId)) }
        changed()
        return peer
    }

    private fun onTrack(peer: Peer, track: MediaStreamTrack?, streamId: String?) {
        if (peers[peer.id] !== peer || track == null) return
        val stream = streamId ?: track.id()
        when (track) {
            is AudioTrack -> peer.audios[track.id()] = track to stream
            is VideoTrack -> {
                peer.video = track
                peer.videoStream = stream
            }
        }
        applyVolumes()
        changed()
    }

    /** Voz y sonido de la transmisión, cada uno con su volumen; ensordecido apaga todo. */
    private fun applyVolumes() {
        for (peer in peers.values) {
            for ((track, stream) in peer.audios.values) {
                val screen = stream == peer.videoStream
                val volume = if (deafened) 0.0 else if (screen) screenAudioVolume else 1.0
                runCatching {
                    track.setVolume(volume)
                    track.setEnabled(volume > 0)
                }
            }
        }
    }

    private suspend fun sendOffer(peer: Peer) {
        val id = peer.id
        val pc = peer.pc
        if (peers[id] !== peer || pc.signalingState() != PeerConnection.SignalingState.STABLE || peer.makingOffer) return
        // En una sesión nueva inicia una sola punta (el id menor), después de que la otra confirmó el canal.
        if (peerSessions[id] != null && pc.remoteDescription == null && (myId > id || !peer.signallingReady)) return
        peer.makingOffer = true
        try {
            if (!setLocal(pc)) return
            val local = pc.localDescription
            if (peers[id] === peer && local?.type == SessionDescription.Type.OFFER) {
                send(id, JSONObject().put("kind", "offer").put("sdp", sdpJson(local)))
            }
        } finally {
            peer.makingOffer = false
        }
    }

    private suspend fun applySignal(from: String, payload: JSONObject) {
        val kind = payload.optString("kind")
        if (kind.isEmpty()) return
        if (from !in desired && !peers.containsKey(from)) return
        if (payload.has("room")) {
            val toSession = payload.optString("toSession")
            val expected = peerSessions[from]
            if (payload.optString("room") != room ||
                (toSession.isNotEmpty() && toSession != mySession) ||
                (expected != null && payload.optString("fromSession") != expected)) return
        }

        if (kind == "reset") {
            Log.i(TAG, "$from pidió rearmar la conexión")
            drop(from)
            if (from in desired) openPeer(from)
            return
        }

        val peer = peerFor(from) ?: return
        val pc = peer.pc
        val polite = myId > from
        when (kind) {
            "ready" -> {
                if (peerSessions[from] == null) return
                val first = !peer.signallingReady
                peer.signallingReady = true
                if (first) send(from, JSONObject().put("kind", "ready"))
                if (pc.signalingState() == PeerConnection.SignalingState.HAVE_LOCAL_OFFER) {
                    pc.localDescription?.let { send(from, JSONObject().put("kind", "offer").put("sdp", sdpJson(it))) }
                } else if (pc.remoteDescription == null && pc.transceivers.isNotEmpty()) {
                    sendOffer(peer)
                }
            }

            "offer" -> {
                val sdp = payload.optJSONObject("sdp") ?: return
                val collision = peer.makingOffer || pc.signalingState() != PeerConnection.SignalingState.STABLE
                if (!polite && collision) return
                if (!setRemote(pc, SessionDescription(SessionDescription.Type.OFFER, sdp.optString("sdp")))) {
                    Log.w(TAG, "$from: no pude aplicar la oferta; se rearma")
                    rebuild(from)
                    return
                }
                if (peers[from] !== peer) return
                peer.remoteReady = true
                flushCandidates(peer)
                if (!setLocal(pc)) return
                val local = pc.localDescription ?: return
                if (peers[from] === peer) send(from, JSONObject().put("kind", "answer").put("sdp", sdpJson(local)))
            }

            "answer" -> {
                if (pc.signalingState() != PeerConnection.SignalingState.HAVE_LOCAL_OFFER) return
                val sdp = payload.optJSONObject("sdp") ?: return
                if (!setRemote(pc, SessionDescription(SessionDescription.Type.ANSWER, sdp.optString("sdp")))) return
                if (peers[from] !== peer) return
                peer.remoteReady = true
                flushCandidates(peer)
            }

            "candidate" -> {
                val value = payload.optJSONObject("candidate") ?: return
                val text = value.optString("candidate")
                if (text.isEmpty()) return
                val candidate = IceCandidate(value.optString("sdpMid", "0"), value.optInt("sdpMLineIndex", 0), text)
                if (!peer.remoteReady) peer.pendingCandidates += candidate else pc.addIceCandidate(candidate)
            }
        }
    }

    private fun flushCandidates(peer: Peer) {
        for (candidate in peer.pendingCandidates) peer.pc.addIceCandidate(candidate)
        peer.pendingCandidates.clear()
    }

    /** Tira la conexión y la arma de cero en las dos puntas (con espera creciente). */
    private suspend fun rebuild(id: String) {
        val count = (rebuilds[id] ?: 0) + 1
        rebuilds[id] = count
        rebuildAt[id] = System.currentTimeMillis() + (5000L shl (count - 1).coerceAtMost(4))
        drop(id)
        if (id !in desired) return
        send(id, JSONObject().put("kind", "reset"))
        openPeer(id)
    }

    private fun startWatchdog() {
        if (watchdog != null) return
        val tick = object : Runnable {
            override fun run() {
                scope.launch { checkPeers() }
                main.postDelayed(this, 3000)
            }
        }
        watchdog = tick
        main.postDelayed(tick, 3000)
    }

    private fun stopWatchdog() {
        watchdog?.let { main.removeCallbacks(it) }
        watchdog = null
    }

    private var ticks = 0

    private suspend fun checkPeers() {
        val now = System.currentTimeMillis()
        // Diagnóstico (logcat, etiqueta pelacord-voz): bytes que llegan y salen por conexión.
        if (++ticks % 3 == 0) {
            for (peer in peers.values) {
                peer.pc.getStats { report ->
                    val totals = sortedMapOf<String, Long>()
                    for (stat in report.statsMap.values) {
                        if (stat.type == "media-source") {
                            (stat.members["audioLevel"] as? Number)?.let { totals["mic_level_x1000"] = (it.toDouble() * 1000).toLong() }
                        }
                        val kind = stat.members["kind"] as? String ?: continue
                        when (stat.type) {
                            "inbound-rtp" -> totals["in_$kind"] = (totals["in_$kind"] ?: 0) + ((stat.members["bytesReceived"] as? Number)?.toLong() ?: 0)
                            "outbound-rtp" -> totals["out_$kind"] = (totals["out_$kind"] ?: 0) + ((stat.members["bytesSent"] as? Number)?.toLong() ?: 0)
                        }
                    }
                    Log.i(TAG, "${peer.id} ${peer.state} $totals")
                }
            }
        }
        for (id in desired.toList()) {
            val peer = peers[id]
            if (peer == null) {
                if (now >= (rebuildAt[id] ?: 0)) openPeer(id)
                continue
            }
            if (peer.state == PeerConnection.PeerConnectionState.CONNECTED) continue
            val limit = if (peer.state == PeerConnection.PeerConnectionState.NEW ||
                peer.state == PeerConnection.PeerConnectionState.CONNECTING) 25000 else 12000
            if (now - peer.badSince > limit && now >= (rebuildAt[id] ?: 0)) {
                Log.i(TAG, "$id: no conecta (${peer.state}); se rearma")
                rebuild(id)
            }
        }
    }

    private suspend fun setLocal(pc: PeerConnection): Boolean = suspendCancellableCoroutine { cont ->
        pc.setLocalDescription(object : SdpObserver {
            override fun onSetSuccess() { if (cont.isActive) cont.resume(true) }
            override fun onSetFailure(error: String?) {
                Log.w(TAG, "setLocalDescription: $error")
                if (cont.isActive) cont.resume(false)
            }
            override fun onCreateSuccess(description: SessionDescription?) {}
            override fun onCreateFailure(error: String?) { if (cont.isActive) cont.resume(false) }
        })
    }

    private suspend fun setRemote(pc: PeerConnection, description: SessionDescription): Boolean = suspendCancellableCoroutine { cont ->
        pc.setRemoteDescription(object : SdpObserver {
            override fun onSetSuccess() { if (cont.isActive) cont.resume(true) }
            override fun onSetFailure(error: String?) {
                Log.w(TAG, "setRemoteDescription: $error")
                if (cont.isActive) cont.resume(false)
            }
            override fun onCreateSuccess(description: SessionDescription?) {}
            override fun onCreateFailure(error: String?) { if (cont.isActive) cont.resume(false) }
        }, description)
    }
}
