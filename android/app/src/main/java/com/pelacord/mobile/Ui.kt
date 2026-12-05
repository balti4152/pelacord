package com.pelacord.mobile

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import kotlinx.coroutines.launch
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

private val Bg = Color(0xFF1E1F22)
private val Panel = Color(0xFF2B2D31)
private val Chat = Color(0xFF313338)
private val Accent = Color(0xFF5865F2)
private val Muted = Color(0xFF949BA4)
private val Text1 = Color(0xFFF2F3F5)
private val Danger = Color(0xFFDA373C)
private val Online = Color(0xFF23A55A)

@Composable
fun PelaTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = darkColorScheme(primary = Accent, background = Bg, surface = Panel, onSurface = Text1, onBackground = Text1),
        content = content,
    )
}

/** Colores de la PC: `hsl(h, s%, l%)` o `#rrggbb`. */
fun parseColor(value: String?): Color {
    if (value.isNullOrBlank()) return Accent
    if (value.startsWith("#")) return runCatching { Color(android.graphics.Color.parseColor(value)) }.getOrDefault(Accent)
    val match = Regex("""hsla?\(\s*([\d.]+)[,\s]+([\d.]+)%[,\s]+([\d.]+)%""").find(value) ?: return Accent
    val (h, s, l) = match.destructured
    return Color.hsl(h.toFloat() % 360f, s.toFloat() / 100f, l.toFloat() / 100f)
}

private sealed interface Screen {
    data object Home : Screen
    data class Chat(val channelId: String) : Screen
    data class Stream(val peerId: String) : Screen
}

@Composable
fun PelaRoot(pela: Pela) {
    Box(Modifier.fillMaxSize().background(Bg)) {
        if (pela.account == null) LoginScreen(pela) else MainScreen(pela)
    }
}

@Composable
private fun LoginScreen(pela: Pela) {
    var login by rememberSaveable { mutableStateOf("") }
    var password by rememberSaveable { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf(pela.notice) }
    val scope = rememberCoroutineScope()
    val submit = {
        if (!busy && login.isNotBlank() && password.isNotEmpty()) {
            busy = true
            error = null
            scope.launch {
                try {
                    pela.login(login, password)
                    pela.notice = null
                } catch (failure: Exception) {
                    error = failure.message ?: "No se pudo entrar"
                } finally {
                    busy = false
                }
            }
        }
    }
    Column(
        Modifier.fillMaxSize().statusBarsPadding().imePadding().padding(28.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text("PelaCord", color = Text1, fontSize = 30.sp, fontWeight = FontWeight.Bold)
        Text("Entrá con la misma cuenta que en la PC.", color = Muted, modifier = Modifier.padding(top = 6.dp, bottom = 24.dp))
        OutlinedTextField(
            value = login, onValueChange = { login = it }, singleLine = true,
            label = { Text("Mail o usuario") }, colors = fieldColors(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next),
            modifier = Modifier.fillMaxWidth(),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            value = password, onValueChange = { password = it }, singleLine = true,
            label = { Text("Contraseña") }, colors = fieldColors(),
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Go),
            keyboardActions = KeyboardActions(onGo = { submit() }),
            modifier = Modifier.fillMaxWidth(),
        )
        if (error != null) Text(error!!, color = Danger, modifier = Modifier.padding(top = 12.dp))
        Button(
            onClick = { submit() }, enabled = !busy,
            modifier = Modifier.fillMaxWidth().padding(top = 20.dp).height(48.dp),
            colors = ButtonDefaults.buttonColors(containerColor = Accent),
        ) {
            if (busy) CircularProgressIndicator(Modifier.size(20.dp), color = Color.White, strokeWidth = 2.dp) else Text("Entrar")
        }
    }
}

@Composable
private fun fieldColors() = OutlinedTextFieldDefaults.colors(
    focusedTextColor = Text1, unfocusedTextColor = Text1,
    focusedBorderColor = Accent, unfocusedBorderColor = Color(0xFF4E5058),
    focusedLabelColor = Accent, unfocusedLabelColor = Muted, cursorColor = Accent,
)

@Composable
private fun MainScreen(pela: Pela) {
    var screen by remember { mutableStateOf<Screen>(Screen.Home) }
    val context = LocalContext.current
    var pendingJoin by remember { mutableStateOf<String?>(null) }
    val permissions = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        val channel = pendingJoin
        pendingJoin = null
        if (result[Manifest.permission.RECORD_AUDIO] == true && channel != null) pela.joinVoice(channel)
        else if (channel != null) pela.notice = "Sin permiso del micrófono no se puede entrar a la llamada"
    }
    val join: (String) -> Unit = { channelId ->
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            pela.joinVoice(channelId)
        } else {
            pendingJoin = channelId
            val wanted = mutableListOf(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 33) wanted += Manifest.permission.POST_NOTIFICATIONS
            if (Build.VERSION.SDK_INT >= 31) wanted += Manifest.permission.BLUETOOTH_CONNECT
            permissions.launch(wanted.toTypedArray())
        }
    }

    BackHandler(enabled = screen != Screen.Home) {
        if (screen is Screen.Chat) pela.openChannel(null)
        screen = Screen.Home
    }

    Column(Modifier.fillMaxSize()) {
        Box(Modifier.weight(1f)) {
            when (val current = screen) {
                Screen.Home -> HomeScreen(
                    pela,
                    openChat = { pela.openChannel(it); screen = Screen.Chat(it) },
                    join = join,
                    watch = { screen = Screen.Stream(it) },
                )
                is Screen.Chat -> ChatScreen(pela, current.channelId) { pela.openChannel(null); screen = Screen.Home }
                is Screen.Stream -> StreamScreen(pela, current.peerId) { screen = Screen.Home }
            }
        }
        if (pela.voiceChannel != null && screen !is Screen.Stream) CallBar(pela)
    }

    pela.notice?.let { text ->
        LaunchedEffect(text) {
            kotlinx.coroutines.delay(4000)
            if (pela.notice == text) pela.notice = null
        }
        Box(Modifier.fillMaxSize().navigationBarsPadding().padding(16.dp), contentAlignment = Alignment.BottomCenter) {
            Text(text, color = Text1, modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(Color(0xFF111214)).padding(12.dp))
        }
    }
}

@Composable
private fun TopBar(title: String, onBack: (() -> Unit)? = null, trailing: @Composable () -> Unit = {}) {
    Row(
        Modifier.fillMaxWidth().background(Panel).statusBarsPadding().height(52.dp).padding(horizontal = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (onBack != null) TextButton(onClick = onBack) { Text("Atrás", color = Text1) }
        else Spacer(Modifier.width(8.dp))
        Text(title, color = Text1, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, maxLines = 1,
            overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        trailing()
    }
}

@Composable
private fun HomeScreen(pela: Pela, openChat: (String) -> Unit, join: (String) -> Unit, watch: (String) -> Unit) {
    Column(Modifier.fillMaxSize()) {
        TopBar("PelaCord") {
            Box(Modifier.size(10.dp).clip(CircleShape).background(if (pela.connected) Online else Danger))
            Text(if (pela.connected) "Conectado" else "Conectando", color = Muted, fontSize = 13.sp, modifier = Modifier.padding(start = 6.dp, end = 4.dp))
            TextButton(onClick = { pela.logout() }) { Text("Salir", color = Muted) }
        }
        val text = pela.channels.filter { it.type == "text" }
        val voice = pela.channels.filter { it.type == "voice" }
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 8.dp)) {
            item { Section("Canales de texto") }
            items(text, key = { it.id }) { channel ->
                val count = pela.unread[channel.id] ?: 0
                Row(
                    Modifier.fillMaxWidth().clickable { openChat(channel.id) }.padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("#", color = Muted, fontSize = 20.sp, modifier = Modifier.width(22.dp))
                    Text(channel.name, color = if (count > 0) Text1 else Color(0xFFB5BAC1), fontSize = 16.sp,
                        fontWeight = if (count > 0) FontWeight.SemiBold else FontWeight.Normal, modifier = Modifier.weight(1f))
                    if (count > 0) {
                        Text(if (count > 99) "99+" else "$count", color = Color.White, fontSize = 12.sp,
                            modifier = Modifier.clip(RoundedCornerShape(10.dp)).background(Danger).padding(horizontal = 7.dp, vertical = 2.dp))
                    }
                }
            }
            item { Section("Canales de voz") }
            items(voice, key = { it.id }) { channel ->
                val inside = pela.voiceChannel == channel.id
                Column {
                    Row(
                        Modifier.fillMaxWidth().clickable { if (!inside) join(channel.id) }.padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        SpeakerGlyph(Modifier.size(18.dp), if (inside) Online else Muted)
                        Spacer(Modifier.width(6.dp))
                        Text(channel.name, color = if (inside) Text1 else Color(0xFFB5BAC1), fontSize = 16.sp, modifier = Modifier.weight(1f))
                        if (!inside) Text("Entrar", color = Accent, fontSize = 14.sp)
                    }
                    for (member in pela.callMembers(channel.id)) {
                        Row(
                            Modifier.fillMaxWidth().padding(start = 44.dp, end = 16.dp, top = 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Avatar(member.label, member.color, 24)
                            Spacer(Modifier.width(8.dp))
                            Text(if (member.isMe) "${member.label} (vos)" else member.label, color = Color(0xFFDBDEE1), fontSize = 14.sp,
                                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                            if (member.sharing) {
                                Text("EN VIVO", color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.Bold,
                                    modifier = Modifier.clip(RoundedCornerShape(4.dp)).background(Danger)
                                        .clickable(enabled = inside) { watch(member.id) }.padding(horizontal = 6.dp, vertical = 2.dp))
                                if (inside) Text("Ver", color = Accent, fontSize = 14.sp,
                                    modifier = Modifier.clickable { watch(member.id) }.padding(start = 8.dp))
                            }
                            if (member.deafened) HeadphonesGlyph(Modifier.padding(start = 6.dp).size(16.dp), Danger, slashed = true)
                            else if (member.muted) MicGlyph(Modifier.padding(start = 6.dp).size(16.dp), Danger, slashed = true)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Section(title: String) {
    Text(title.uppercase(), color = Muted, fontSize = 12.sp, fontWeight = FontWeight.Bold,
        modifier = Modifier.padding(start = 16.dp, top = 16.dp, bottom = 4.dp))
}

@Composable
private fun Avatar(name: String, color: String, size: Int) {
    Box(Modifier.size(size.dp).clip(CircleShape).background(parseColor(color)), contentAlignment = Alignment.Center) {
        Text(name.take(1).uppercase(), color = Color.White, fontSize = (size * 0.45f).sp, fontWeight = FontWeight.Bold)
    }
}

private val timeFormat = SimpleDateFormat("HH:mm", Locale("es", "AR"))
private val dateFormat = SimpleDateFormat("dd/MM HH:mm", Locale("es", "AR"))

private fun formatTime(millis: Long): String {
    val then = Calendar.getInstance().apply { timeInMillis = millis }
    val now = Calendar.getInstance()
    val today = then.get(Calendar.YEAR) == now.get(Calendar.YEAR) && then.get(Calendar.DAY_OF_YEAR) == now.get(Calendar.DAY_OF_YEAR)
    return (if (today) timeFormat else dateFormat).format(Date(millis))
}

@Composable
private fun ChatScreen(pela: Pela, channelId: String, onBack: () -> Unit) {
    val channel = pela.channels.firstOrNull { it.id == channelId }
    val list = pela.messages[channelId].orEmpty()
    var draft by rememberSaveable(channelId) { mutableStateOf("") }
    val state = rememberLazyListState()
    LaunchedEffect(list.size) { if (list.isNotEmpty()) state.scrollToItem(list.size - 1) }

    Column(Modifier.fillMaxSize().background(Chat).imePadding()) {
        TopBar("# ${channel?.name ?: "canal"}", onBack)
        Box(Modifier.weight(1f)) {
            if (list.isEmpty()) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    if (pela.loadingHistory) CircularProgressIndicator(color = Accent) else Text("Todavía no hay mensajes.", color = Muted)
                }
            }
            LazyColumn(Modifier.fillMaxSize(), state = state, contentPadding = PaddingValues(vertical = 8.dp)) {
                items(list.size, key = { list[it].id }) { index ->
                    val message = list[index]
                    val previous = list.getOrNull(index - 1)
                    val grouped = previous != null && previous.authorId == message.authorId && message.createdAt - previous.createdAt < 5 * 60_000
                    MessageRow(message, grouped)
                }
            }
        }
        Row(
            Modifier.fillMaxWidth().background(Chat).navigationBarsPadding().padding(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedTextField(
                value = draft, onValueChange = { draft = it },
                placeholder = { Text("Mensaje en #${channel?.name ?: ""}", color = Muted) },
                colors = fieldColors(), maxLines = 5,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { pela.send(channelId, draft); draft = "" }),
                modifier = Modifier.weight(1f),
            )
            Button(
                onClick = { pela.send(channelId, draft); draft = "" },
                enabled = draft.isNotBlank(),
                colors = ButtonDefaults.buttonColors(containerColor = Accent),
                modifier = Modifier.padding(start = 8.dp),
            ) { Text("Enviar") }
        }
    }
}

@Composable
private fun MessageRow(message: Msg, grouped: Boolean) {
    val attachments = message.raw?.optJSONArray("attachments")?.length() ?: 0
    Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = if (grouped) 1.dp else 10.dp)) {
        if (grouped) Spacer(Modifier.width(40.dp)) else Avatar(message.authorName.ifEmpty { "?" }, message.authorColor, 40)
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            if (!grouped) {
                Row(verticalAlignment = Alignment.Bottom) {
                    Text(message.authorName.ifEmpty { "Alguien" }, color = parseColor(message.authorColor).let { if (it == Accent) Text1 else it },
                        fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
                    Text(formatTime(message.createdAt), color = Muted, fontSize = 11.sp, modifier = Modifier.padding(start = 8.dp, bottom = 1.dp))
                }
            }
            if (message.content.isNotEmpty()) {
                Text(message.content + if (message.edited) "  (editado)" else "", color = Color(0xFFDBDEE1), fontSize = 15.sp)
            }
            if (attachments > 0) {
                Text(if (attachments == 1) "1 adjunto (abrilo en la PC)" else "$attachments adjuntos (abrilos en la PC)",
                    color = Muted, fontSize = 13.sp)
            }
        }
    }
}

@Composable
private fun CallBar(pela: Pela) {
    val channel = pela.channels.firstOrNull { it.id == pela.voiceChannel }
    val members = pela.voiceChannel?.let { pela.callMembers(it) }.orEmpty()
    val connecting = pela.remotes.count { it.state != "connected" }
    Column(Modifier.fillMaxWidth().background(Panel).navigationBarsPadding().padding(horizontal = 12.dp, vertical = 8.dp)) {
        Text("Conectado a la voz", color = Online, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
        Text(
            "${channel?.name ?: "Voz"} · ${members.size} ${if (members.size == 1) "persona" else "personas"}" +
                if (connecting > 0) " · conectando $connecting" else "",
            color = Muted, fontSize = 12.sp,
        )
        Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            CallButton(if (pela.muted) "Activar" else "Silenciar", pela.muted, Modifier.weight(1f), { pela.mute(!pela.muted) }) {
                MicGlyph(Modifier.size(20.dp), Color.White, slashed = pela.muted)
            }
            CallButton(if (pela.deafened) "Escuchar" else "Ensordecer", pela.deafened, Modifier.weight(1f), { pela.deafen(!pela.deafened) }) {
                HeadphonesGlyph(Modifier.size(20.dp), Color.White, slashed = pela.deafened)
            }
            CallButton(if (pela.speaker) "Altavoz" else "Auricular", false, Modifier.weight(1f), { pela.toggleSpeaker() }) {
                SpeakerGlyph(Modifier.size(20.dp), Color.White)
            }
            CallButton("Salir", true, Modifier.weight(1f), { pela.leaveVoice() }) {
                HangupGlyph(Modifier.size(20.dp), Color.White)
            }
        }
    }
}

@Composable
private fun CallButton(label: String, active: Boolean, modifier: Modifier, onClick: () -> Unit, icon: @Composable () -> Unit) {
    Column(
        modifier.clip(RoundedCornerShape(10.dp)).background(if (active) Danger else Color(0xFF3F4147))
            .clickable(onClick = onClick).padding(vertical = 8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        icon()
        Text(label, color = Color.White, fontSize = 11.sp, maxLines = 1, modifier = Modifier.padding(top = 2.dp))
    }
}

@Composable
private fun StreamScreen(pela: Pela, peerId: String, onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    val remote = pela.remotes.firstOrNull { it.peerId == peerId }
    val member = pela.voiceChannel?.let { channel -> pela.callMembers(channel).firstOrNull { it.id == peerId } }
    val track = remote?.video
    val live = member?.sharing == true && track != null
    Box(Modifier.fillMaxSize().background(Color.Black)) {
        if (live) {
            val egl = remember { pela.eglContext }
            val renderer = remember { mutableStateOf<SurfaceViewRenderer?>(null) }
            // La vista toma la proporción del video: así se ve entero (con bandas), sin recortes.
            var aspect by remember { mutableStateOf(16f / 9f) }
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                AndroidView(
                    factory = { context ->
                        SurfaceViewRenderer(context).apply {
                            init(egl, object : RendererCommon.RendererEvents {
                                override fun onFirstFrameRendered() {}
                                override fun onFrameResolutionChanged(width: Int, height: Int, rotation: Int) {
                                    if (width <= 0 || height <= 0) return
                                    val ratio = if (rotation % 180 == 0) width.toFloat() / height else height.toFloat() / width
                                    post { aspect = ratio }
                                }
                            })
                            setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
                            renderer.value = this
                        }
                    },
                    modifier = Modifier.aspectRatio(aspect),
                )
            }
            DisposableEffect(track, renderer.value) {
                val view = renderer.value
                if (view != null) track.addSink(view)
                onDispose { if (view != null) runCatching { track.removeSink(view) } }
            }
            DisposableEffect(Unit) { onDispose { renderer.value?.release() } }
        } else {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text(if (member?.sharing == true) "Esperando la imagen..." else "No está transmitiendo.", color = Muted)
            }
        }
        Column(Modifier.fillMaxWidth().background(Color(0x99000000)).statusBarsPadding().padding(horizontal = 8.dp, vertical = 4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = onBack) { Text("Cerrar", color = Text1) }
                Text("Pantalla de ${member?.label ?: "alguien"}", color = Text1, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            }
            if (remote?.hasScreenAudio == true) {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(start = 12.dp, end = 12.dp)) {
                    Text("Sonido", color = Muted, fontSize = 13.sp)
                    Slider(
                        value = pela.screenAudio.toFloat(), onValueChange = { pela.setScreenAudioVolume(it.toDouble()) },
                        modifier = Modifier.weight(1f).padding(horizontal = 10.dp),
                    )
                    TextButton(onClick = { pela.setScreenAudioVolume(if (pela.screenAudio > 0) 0.0 else 1.0) }) {
                        Text(if (pela.screenAudio > 0) "Silenciar" else "Activar", color = Accent)
                    }
                }
            }
        }
    }
}

// ---------- Íconos (dibujados, sin depender de una librería de íconos) ----------

@Composable
private fun MicGlyph(modifier: Modifier, color: Color, slashed: Boolean = false) {
    Canvas(modifier) {
        val w = size.width
        val h = size.height
        val stroke = Stroke(width = w * 0.1f, cap = StrokeCap.Round)
        drawRoundRect(color, topLeft = Offset(w * 0.36f, h * 0.08f), size = androidx.compose.ui.geometry.Size(w * 0.28f, h * 0.5f),
            cornerRadius = androidx.compose.ui.geometry.CornerRadius(w * 0.14f))
        drawArc(color, 0f, 180f, false, topLeft = Offset(w * 0.22f, h * 0.3f), size = androidx.compose.ui.geometry.Size(w * 0.56f, h * 0.45f), style = stroke)
        drawLine(color, Offset(w * 0.5f, h * 0.75f), Offset(w * 0.5f, h * 0.92f), strokeWidth = w * 0.1f, cap = StrokeCap.Round)
        if (slashed) drawLine(color, Offset(w * 0.12f, h * 0.1f), Offset(w * 0.88f, h * 0.9f), strokeWidth = w * 0.1f, cap = StrokeCap.Round)
    }
}

@Composable
private fun HeadphonesGlyph(modifier: Modifier, color: Color, slashed: Boolean = false) {
    Canvas(modifier) {
        val w = size.width
        val h = size.height
        drawArc(color, 180f, 180f, false, topLeft = Offset(w * 0.14f, h * 0.14f), size = androidx.compose.ui.geometry.Size(w * 0.72f, h * 0.72f),
            style = Stroke(width = w * 0.1f, cap = StrokeCap.Round))
        drawRoundRect(color, topLeft = Offset(w * 0.1f, h * 0.5f), size = androidx.compose.ui.geometry.Size(w * 0.2f, h * 0.36f),
            cornerRadius = androidx.compose.ui.geometry.CornerRadius(w * 0.06f))
        drawRoundRect(color, topLeft = Offset(w * 0.7f, h * 0.5f), size = androidx.compose.ui.geometry.Size(w * 0.2f, h * 0.36f),
            cornerRadius = androidx.compose.ui.geometry.CornerRadius(w * 0.06f))
        if (slashed) drawLine(color, Offset(w * 0.1f, h * 0.1f), Offset(w * 0.9f, h * 0.9f), strokeWidth = w * 0.1f, cap = StrokeCap.Round)
    }
}

@Composable
private fun SpeakerGlyph(modifier: Modifier, color: Color) {
    Canvas(modifier) {
        val w = size.width
        val h = size.height
        val body = androidx.compose.ui.graphics.Path().apply {
            moveTo(w * 0.1f, h * 0.38f); lineTo(w * 0.3f, h * 0.38f); lineTo(w * 0.55f, h * 0.15f)
            lineTo(w * 0.55f, h * 0.85f); lineTo(w * 0.3f, h * 0.62f); lineTo(w * 0.1f, h * 0.62f); close()
        }
        drawPath(body, color)
        drawArc(color, -45f, 90f, false, topLeft = Offset(w * 0.45f, h * 0.28f), size = androidx.compose.ui.geometry.Size(w * 0.3f, h * 0.44f),
            style = Stroke(width = w * 0.08f, cap = StrokeCap.Round))
        drawArc(color, -45f, 90f, false, topLeft = Offset(w * 0.4f, h * 0.12f), size = androidx.compose.ui.geometry.Size(w * 0.52f, h * 0.76f),
            style = Stroke(width = w * 0.08f, cap = StrokeCap.Round))
    }
}

@Composable
private fun HangupGlyph(modifier: Modifier, color: Color) {
    Canvas(modifier) {
        val w = size.width
        val h = size.height
        drawArc(color, 200f, 140f, false, topLeft = Offset(w * 0.08f, h * 0.3f), size = androidx.compose.ui.geometry.Size(w * 0.84f, h * 0.6f),
            style = Stroke(width = w * 0.14f, cap = StrokeCap.Round))
    }
}
