package com.pelacord.mobile

import android.content.Context
import android.content.Intent
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

/** Lo que se sabe de cada dispositivo conectado a la malla (su presencia). */
data class PeerInfo(
    val id: String,
    val name: String,
    val color: String,
    val channelId: String?,
    val muted: Boolean,
    val deafened: Boolean,
    val sharing: Boolean,
    val voiceSession: String?,
    val session: Long,
    val seq: Long,
    val lastSeen: Long,
)

/** Una entrada de la llamada, ya numerada ("balti 2" si la cuenta está desde dos dispositivos). */
data class CallMember(val id: String, val label: String, val color: String, val muted: Boolean, val deafened: Boolean, val sharing: Boolean, val isMe: Boolean)

/** La cuenta a la que pertenece un peerId (un dispositivo extra es `<cuenta>~<dispositivo>`). */
fun accountOf(peerId: String) = peerId.substringBefore('~')

private val DEFAULT_CHANNELS = listOf(
    Channel("ch-general", "text", "general", "Canales de texto"),
    Channel("ch-random", "text", "random", "Canales de texto"),
    Channel("ch-memes", "text", "memes", "Canales de texto"),
    Channel("ch-voice-general", "voice", "General", "Canales de voz"),
    Channel("ch-voice-gaming", "voice", "Gaming", "Canales de voz"),
)

/** El canal del soundboard no es un chat (ver src/state/store.tsx). */
private const val SOUNDBOARD_CHANNEL = "ch-soundboard"

/**
 * El estado de la app y todo lo que habla con la red. Vive mientras viva el proceso: la llamada
 * sigue con la pantalla apagada gracias a CallService.
 *
 * Todos los cambios se hacen en el hilo principal (los estados de Compose se leen desde ahí).
 */
class Pela(private val context: Context) {
    private val prefs = context.getSharedPreferences("pelacord", Context.MODE_PRIVATE)
    private val main = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager

    var account by mutableStateOf(loadAccount())
        private set
    var connected by mutableStateOf(false)
        private set
    var channels by mutableStateOf(loadChannels())
        private set
    /** Mensajes vivos por canal, ordenados. */
    var messages by mutableStateOf<Map<String, List<Msg>>>(emptyMap())
        private set
    var peers by mutableStateOf<Map<String, PeerInfo>>(emptyMap())
        private set
    val unread = mutableStateMapOf<String, Int>()
    var activeChannel by mutableStateOf<String?>(null)
        private set
    var loadingHistory by mutableStateOf(false)
        private set
    var notice by mutableStateOf<String?>(null)

    var voiceChannel by mutableStateOf<String?>(null)
        private set
    var muted by mutableStateOf(false)
        private set
    var deafened by mutableStateOf(false)
        private set
    var speaker by mutableStateOf(true)
        private set
    var screenAudio by mutableStateOf(1.0)
        private set
    var remotes by mutableStateOf<List<RemoteMedia>>(emptyList())
        private set

    /** Este celular: `<cuenta>~<dispositivo>`. La PC sigue entrando con el id de la cuenta. */
    private val deviceId: String = prefs.getString("device", null) ?: ("cel" + UUID.randomUUID().toString().replace("-", "").take(8)).also {
        prefs.edit().putString("device", it).apply()
    }
    val peerId get() = account?.let { "${it.id}~$deviceId" } ?: ""

    private val session = System.currentTimeMillis()
    private var seq = 0L
    private var joinedAt: Long? = null
    private val voiceSession get() = joinedAt?.let { "$session:$it" }
    /** Desde cuándo estoy en la llamada (para el reloj de la pantalla de llamada). */
    val callStartedAt get() = joinedAt

    private val log = HashMap<String, Msg>()
    private val synced = HashSet<String>()
    private val pendingCloud = LinkedHashSet<String>()
    private var mesh: Mesh? = null
    private var voice: Voice? = null
    private var started = false
    private val logFile = File(context.filesDir, "mensajes.json")

    private val ticker = object : Runnable {
        override fun run() {
            publishPresence()
            expirePeers()
            main.postDelayed(this, 3000)
        }
    }

    // ---------- Sesión ----------

    private fun loadAccount(): Account? {
        val id = prefs.getString("account.id", null) ?: return null
        val token = prefs.getString("account.token", null) ?: return null
        return Account(id, prefs.getString("account.username", "") ?: "", prefs.getString("account.color", "") ?: "", token)
    }

    suspend fun login(login: String, password: String) {
        val value = Server.login(login.trim(), password)
        prefs.edit()
            .putString("account.id", value.id)
            .putString("account.username", value.username)
            .putString("account.color", value.color)
            .putString("account.token", value.token)
            .apply()
        account = value
        start()
    }

    fun logout() {
        val token = account?.token
        leaveVoice()
        stop()
        prefs.edit().remove("account.id").remove("account.username").remove("account.color").remove("account.token").apply()
        account = null
        log.clear()
        messages = emptyMap()
        logFile.delete()
        if (token != null) scope.launch { Server.logout(token) }
    }

    fun start() {
        val me = account ?: return
        if (started) return
        started = true
        loadLog()
        mesh = Mesh(me.token, peerId, me.username, ::onPacket) { open ->
            connected = open
            if (open) {
                publishPresence()
                retryCloud()
            }
        }.also { it.start() }
        main.removeCallbacks(ticker)
        main.post(ticker)
        refreshChannels()
        // La sesión guardada pudo vencer: si el servidor la rechaza, se vuelve al login.
        scope.launch {
            if (Server.me(me.token) == false) {
                notice = "La sesión venció. Entrá de nuevo."
                logout()
            }
        }
    }

    private fun stop() {
        started = false
        main.removeCallbacks(ticker)
        mesh?.let { m ->
            m.send("leave", JSONObject().put("session", session))
            main.postDelayed({ m.stop() }, 300)
        }
        mesh = null
        connected = false
        peers = emptyMap()
        synced.clear()
    }

    fun onForeground() {
        mesh?.poke()
        refreshChannels()
        activeChannel?.let { fetchHistory(it) }
    }

    // ---------- Canales y mensajes ----------

    /** La última lista que dio Firestore: así no se ven canales de ejemplo si al abrir falla la red. */
    private fun loadChannels(): List<Channel> {
        val text = prefs.getString("channels", null) ?: return DEFAULT_CHANNELS
        return runCatching {
            val list = JSONArray(text)
            (0 until list.length()).map { list.getJSONObject(it) }
                .map { Channel(it.getString("id"), it.getString("type"), it.getString("name"), it.optString("category")) }
        }.getOrNull()?.takeIf { it.isNotEmpty() } ?: DEFAULT_CHANNELS
    }

    private var channelsJob: kotlinx.coroutines.Job? = null

    fun refreshChannels() {
        if (channelsJob?.isActive == true) return
        channelsJob = scope.launch {
            // Si falla (la red todavía no volvió), se reintenta unas veces antes de rendirse.
            for (attempt in 0 until 6) {
                val list = runCatching { Cloud.channels() }.getOrNull()
                if (!list.isNullOrEmpty()) {
                    val shown = list.filter { it.id != SOUNDBOARD_CHANNEL && (it.type == "text" || it.type == "voice") }
                        .sortedWith(compareBy({ it.type != "text" }, { it.name.lowercase() }))
                    channels = shown
                    val saved = JSONArray(shown.map { JSONObject().put("id", it.id).put("type", it.type).put("name", it.name).put("category", it.category) })
                    prefs.edit().putString("channels", saved.toString()).apply()
                    return@launch
                }
                kotlinx.coroutines.delay(2000L shl attempt)
            }
        }
    }

    fun openChannel(channelId: String?) {
        activeChannel = channelId
        if (channelId == null) return
        unread.remove(channelId)
        fetchHistory(channelId)
    }

    /** Canales cuyo historial reciente ya se trajo de Firestore en esta sesión. */
    private val historyLoaded = HashSet<String>()

    private fun fetchHistory(channelId: String) {
        val known = messages[channelId]
        // La primera vez se traen los últimos mensajes aunque ya haya algunos (llegados por la
        // malla); después sólo lo que se creó desde el último conocido.
        val after = if (channelId in historyLoaded) known?.maxOfOrNull { it.createdAt } else null
        loadingHistory = known.isNullOrEmpty()
        scope.launch {
            runCatching { Cloud.messages(channelId, after) }
                .onSuccess {
                    historyLoaded += channelId
                    ingest(it, announce = false)
                }
                .onFailure { if (known.isNullOrEmpty()) notice = it.message }
            loadingHistory = false
        }
    }

    fun send(channelId: String, text: String) {
        val me = account ?: return
        val content = text.trim()
        if (content.isEmpty()) return
        val now = System.currentTimeMillis()
        val message = Msg(
            id = UUID.randomUUID().toString(),
            channelId = channelId,
            authorId = me.id,
            authorName = me.username,
            authorColor = me.color,
            content = content,
            createdAt = now,
            updatedAt = now,
        )
        ingest(listOf(message), announce = false)
        mesh?.send("messages", JSONObject().put("kind", "records").put("records", JSONArray().put(message.toRecord())))
        if (BuildConfig.CLOUD_WRITES) {
            pendingCloud += message.id
            retryCloud()
        }
    }

    private fun retryCloud() {
        for (id in pendingCloud.toList()) {
            val message = log[id] ?: continue
            scope.launch {
                runCatching { Cloud.put(message) }.onSuccess { pendingCloud.remove(id) }
            }
        }
    }

    /** Fusión del log: gana la versión más nueva (igual que mergeRecord en messageLog.ts). */
    private fun ingest(incoming: List<Msg>, announce: Boolean) {
        val touched = HashSet<String>()
        val me = account?.id
        for (message in incoming) {
            val current = log[message.id]
            if (current != null && current.updatedAt >= message.updatedAt) continue
            if (announce && current == null && !message.deleted && message.authorId != me && message.channelId != activeChannel) {
                unread[message.channelId] = (unread[message.channelId] ?: 0) + 1
            }
            log[message.id] = message
            touched += message.channelId
        }
        if (touched.isEmpty()) return
        val next = messages.toMutableMap()
        for (channelId in touched) {
            next[channelId] = log.values.filter { it.channelId == channelId && !it.deleted }
                .sortedWith(compareBy({ it.createdAt }, { it.id }))
        }
        messages = next
        scheduleSave()
    }

    /** Por autor, el mayor updatedAt conocido (watermarks en messageLog.ts). */
    private fun watermarks(): JSONObject {
        val marks = HashMap<String, Long>()
        for (message in log.values) {
            if (message.authorId.isEmpty()) continue
            if (message.updatedAt > (marks[message.authorId] ?: 0)) marks[message.authorId] = message.updatedAt
        }
        return JSONObject(marks as Map<*, *>)
    }

    private val saveTask = Runnable { saveLog() }

    private fun scheduleSave() {
        main.removeCallbacks(saveTask)
        main.postDelayed(saveTask, 2000)
    }

    private fun saveLog() {
        val records = log.values.sortedByDescending { it.createdAt }.take(4000).map { it.toRecord() }
        val text = JSONArray(records).toString()
        scope.launch(Dispatchers.IO) { runCatching { logFile.writeText(text) } }
    }

    private fun loadLog() {
        if (log.isNotEmpty() || !logFile.exists()) return
        val text = runCatching { logFile.readText() }.getOrNull() ?: return
        val list = runCatching { JSONArray(text) }.getOrNull() ?: return
        ingest((0 until list.length()).mapNotNull { Msg.fromRecord(list.getJSONObject(it)) }, announce = false)
    }

    // ---------- Malla ----------

    private fun onPacket(packet: JSONObject) {
        val from = packet.optString("from")
        if (from.isEmpty() || from == peerId) return
        val to = packet.optString("to").ifEmpty { null }
        if (to != null && to != peerId) return
        val payload = packet.opt("payload")
        when (packet.optString("type")) {
            "presence" -> (payload as? JSONObject)?.let { onPresence(from, it) }
            "leave" -> {
                val gone = (payload as? JSONObject)?.optLong("session", -1) ?: -1
                val previous = peers[from]
                if (previous != null && (gone < 0 || previous.session == gone)) {
                    peers = peers - from
                    synced -= from
                    updateRoom()
                }
            }
            "messages" -> (payload as? JSONObject)?.let { onMessages(from, it) }
            "signal" -> if (to == peerId) (payload as? JSONObject)?.let { voice?.onSignal(from, it) }
            "command" -> if (to == peerId) (payload as? JSONObject)?.let { onCommand(it) }
        }
    }

    private fun onPresence(from: String, payload: JSONObject) {
        if (payload.optString("id") != from) return
        val previous = peers[from]
        val session = payload.optLong("session")
        val seq = payload.optLong("seq")
        if (previous != null && (session < previous.session || (session == previous.session && seq in 1 until previous.seq))) return
        val peer = PeerInfo(
            id = from,
            name = payload.optString("name").ifEmpty { "Alguien" },
            color = payload.optString("color"),
            channelId = payload.optString("channelId").ifEmpty { null }.takeUnless { payload.isNull("channelId") },
            muted = payload.optBoolean("muted"),
            deafened = payload.optBoolean("deafened"),
            sharing = payload.optBoolean("sharing"),
            voiceSession = payload.optString("voiceSession").ifEmpty { null }.takeUnless { payload.isNull("voiceSession") },
            session = session,
            seq = seq,
            lastSeen = System.currentTimeMillis(),
        )
        peers = peers + (from to peer)
        // Peer nuevo: le pido el historial que me falta (él me pide el suyo cuando me ve).
        if (synced.add(from)) mesh?.send("messages", JSONObject().put("kind", "sync").put("since", watermarks()), from)
        if (previous?.channelId != peer.channelId || previous?.voiceSession != peer.voiceSession) updateRoom()
    }

    private fun expirePeers() {
        val now = System.currentTimeMillis()
        val stale = peers.values.filter { now - it.lastSeen > 15000 }.map { it.id }
        if (stale.isEmpty()) return
        peers = peers - stale.toSet()
        synced -= stale.toSet()
        updateRoom()
    }

    private fun onMessages(from: String, payload: JSONObject) {
        when (payload.optString("kind")) {
            "records" -> {
                val records = payload.optJSONArray("records") ?: return
                ingest((0 until records.length()).mapNotNull { records.optJSONObject(it)?.let(Msg::fromRecord) }, announce = true)
            }
            "sync" -> {
                // Le contesto SÓLO a él con lo que no tiene; nunca con otro pedido.
                val since = payload.optJSONObject("since") ?: JSONObject()
                val records = log.values.filter { it.updatedAt > since.optLong(it.authorId, 0) }
                if (records.isNotEmpty()) {
                    mesh?.send("messages", JSONObject().put("kind", "records").put("records", JSONArray(records.map { it.toRecord() })), from)
                }
            }
        }
    }

    private fun onCommand(payload: JSONObject) {
        when (payload.optString("kind")) {
            "mute" -> mute(payload.optBoolean("on"))
            "deafen" -> deafen(payload.optBoolean("on"))
            "disconnect" -> leaveVoice()
            "move" -> payload.optString("channelId").ifEmpty { null }?.let { if (voiceChannel != null) joinVoice(it) }
        }
    }

    private fun publishPresence() {
        val me = account ?: return
        val payload = JSONObject()
            .put("id", peerId)
            .put("name", me.username)
            .put("seq", ++seq)
            .put("session", session)
            .put("color", me.color)
            .put("channelId", voiceChannel ?: JSONObject.NULL)
            .put("muted", muted)
            .put("deafened", deafened)
            .put("sharing", false)
            .put("status", "online")
            .put("device", "mobile")
        voiceSession?.let { payload.put("voiceSession", it) }
        mesh?.send("presence", payload)
    }

    // ---------- Llamada ----------

    private fun voiceEngine(): Voice = voice ?: Voice(context, { to, payload -> mesh?.send("signal", payload, to) }) {
        remotes = voice?.remotes() ?: emptyList()
    }.also { engine ->
        engine.iceProvider = { account?.token?.let { Server.iceServers(it) } ?: JSONArray() }
        voice = engine
    }

    fun joinVoice(channelId: String) {
        if (voiceChannel == channelId) return
        voiceChannel = channelId
        joinedAt = System.currentTimeMillis()
        val engine = voiceEngine()
        engine.mute(muted)
        engine.deafen(deafened)
        startAudio()
        context.startForegroundService(Intent(context, CallService::class.java))
        publishPresence()
        updateRoom()
    }

    fun leaveVoice() {
        if (voiceChannel == null) return
        voiceChannel = null
        joinedAt = null
        voice?.setRoom(peerId, null, null, emptyMap())
        context.stopService(Intent(context, CallService::class.java))
        stopAudio()
        publishPresence()
        remotes = emptyList()
    }

    fun mute(value: Boolean) {
        muted = value
        // Escuchar de nuevo también devuelve el micrófono, como en la PC.
        if (!value && deafened) deafen(false)
        voice?.mute(value)
        publishPresence()
    }

    fun deafen(value: Boolean) {
        deafened = value
        voice?.deafen(value)
        voice?.mute(value || muted)
        publishPresence()
    }

    fun setScreenAudioVolume(value: Double) {
        screenAudio = value
        voice?.setScreenAudioVolume(value)
    }

    fun toggleSpeaker() {
        speaker = !speaker
        routeAudio()
    }

    val eglContext get() = voiceEngine().egl.eglBaseContext

    private fun updateRoom() {
        val engine = voice ?: return
        val channel = voiceChannel
        val participants = if (channel == null) emptyMap() else peers.values.filter { it.channelId == channel }.associate { it.id to it.voiceSession }
        engine.setRoom(peerId, channel, voiceSession, participants)
    }

    /** La llamada numerada igual que en la PC: el que entró primero queda con su nombre. */
    fun callMembers(channelId: String): List<CallMember> {
        val me = account
        data class Entry(val member: CallMember, val name: String, val joined: Long)
        fun joinedOf(session: String?) = session?.substringAfter(':')?.toLongOrNull() ?: Long.MAX_VALUE
        val entries = peers.values.filter { it.channelId == channelId }.map {
            Entry(CallMember(it.id, it.name, it.color, it.muted, it.deafened, it.sharing, false), it.name, joinedOf(it.voiceSession))
        }.toMutableList()
        if (me != null && voiceChannel == channelId) {
            entries += Entry(CallMember(peerId, me.username, me.color, muted, deafened, false, true), me.username, joinedAt ?: Long.MAX_VALUE)
        }
        val labels = HashMap<String, String>()
        for (group in entries.groupBy { accountOf(it.member.id) }.values) {
            if (group.size < 2) continue
            group.sortedWith(compareBy({ it.joined }, { it.member.id })).forEachIndexed { index, entry ->
                if (index > 0) labels[entry.member.id] = "${entry.name} ${index + 1}"
            }
        }
        return entries.map { entry -> entry.member.copy(label = labels[entry.member.id] ?: entry.name) }
    }

    private var savedMode = AudioManager.MODE_NORMAL

    private fun startAudio() {
        savedMode = audio.mode
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        routeAudio()
    }

    private fun stopAudio() {
        if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice() else @Suppress("DEPRECATION") { audio.isSpeakerphoneOn = false }
        audio.mode = savedMode
    }

    private fun routeAudio() {
        if (voiceChannel == null) return
        if (Build.VERSION.SDK_INT >= 31) {
            val devices = audio.availableCommunicationDevices
            val wanted = if (speaker) {
                devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
            } else {
                devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET || it.type == AudioDeviceInfo.TYPE_USB_HEADSET }
                    ?: devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
            }
            if (wanted != null) audio.setCommunicationDevice(wanted) else audio.clearCommunicationDevice()
        } else {
            @Suppress("DEPRECATION")
            audio.isSpeakerphoneOn = speaker
        }
    }

    /** Al cerrar la app desde la lista de recientes con la llamada abierta. */
    fun shutdown() {
        leaveVoice()
        stop()
        main.removeCallbacks(saveTask)
        saveLog()
    }
}
