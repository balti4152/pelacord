package com.pelacord.mobile

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.DrawableRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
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
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

// ---------- Paleta del escritorio (src/styles/redesign.css, tema "dusk") ----------

private object P {
    val Surface0 = Color(0xFF08070B)
    val Surface1 = Color(0xFF0E0D12)
    val Surface2 = Color(0xFF131218)
    val Surface3 = Color(0xFF1A1920)
    val Surface4 = Color(0xFF222129)
    val Line = Color.White.copy(alpha = 0.07f)
    val Selected = Color.White.copy(alpha = 0.075f)
    val Accent = Color(0xFF9A5CFF)
    val TextPrimary = Color(0xFFF2F1F5)
    val TextChat = Color(0xFFE6E4EC)
    val TextSecondary = Color(0xFFCFCCD8)
    val TextMuted = Color(0xFFA9A5B5)
    val TextTertiary = Color(0xFF85808F)
    val Danger = Color(0xFFE5484D)
    val Online = Color(0xFF30A46C)
}

private val Geist = FontFamily(
    Font(R.font.geist_regular, FontWeight.Normal),
    Font(R.font.geist_medium, FontWeight.Medium),
    Font(R.font.geist_semibold, FontWeight.SemiBold),
    Font(R.font.geist_bold, FontWeight.Bold),
)

@Composable
fun PelaTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            primary = P.Accent, background = P.Surface0, surface = P.Surface1,
            onSurface = P.TextPrimary, onBackground = P.TextPrimary,
        ),
    ) {
        CompositionLocalProvider(LocalTextStyle provides TextStyle(fontFamily = Geist, color = P.TextPrimary), content = content)
    }
}

/** Colores de la PC: `hsl(h, s%, l%)` o `#rrggbb`. */
fun parseColor(value: String?): Color {
    if (value.isNullOrBlank()) return P.Accent
    if (value.startsWith("#")) return runCatching { Color(android.graphics.Color.parseColor(value)) }.getOrDefault(P.Accent)
    val match = Regex("""hsla?\(\s*([\d.]+)[,\s]+([\d.]+)%[,\s]+([\d.]+)%""").find(value) ?: return P.Accent
    val (h, s, l) = match.destructured
    return Color.hsl(h.toFloat() % 360f, s.toFloat() / 100f, l.toFloat() / 100f)
}

// ---------- Fotos de perfil (las mismas del servidor que usa la PC) ----------

private object Avatars {
    val images = mutableStateMapOf<String, ImageBitmap>()
    private val requested = HashSet<String>()
    private const val MAX_AGE = 12 * 60 * 60 * 1000L

    /** Baja la foto (algunas son GIF de varios MB) y guarda una copia chica en disco por unas horas. */
    suspend fun load(cacheDir: java.io.File, accountId: String) {
        if (!requested.add(accountId)) return
        val file = java.io.File(cacheDir, "fotos/$accountId.png")
        val bitmap = withContext(Dispatchers.IO) {
            if (file.exists() && System.currentTimeMillis() - file.lastModified() < MAX_AGE) {
                BitmapFactory.decodeFile(file.path)?.let { return@withContext it }
            }
            val fresh = runCatching {
                http.newCall(Request.Builder().url("$SERVER_URL/assets/$accountId/avatar").build()).execute().use { response ->
                    if (!response.isSuccessful) return@use null
                    val bytes = response.body.bytes()
                    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                    var sample = 1
                    while (bounds.outWidth / (sample * 2) >= 160) sample *= 2
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
                        ?: decodeFirstFrame(bytes)
                }
            }.onFailure { android.util.Log.w("pelacord-foto", "no se pudo bajar la foto: $it") }.getOrNull()
            if (fresh != null) runCatching {
                file.parentFile?.mkdirs()
                file.outputStream().use { fresh.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
            }
            // Sin red, mejor la copia vieja que la inicial.
            fresh ?: if (file.exists()) BitmapFactory.decodeFile(file.path) else null
        }
        if (bitmap != null) images[accountId] = bitmap.asImageBitmap()
        else requested.remove(accountId)
    }
}

/** Los GIF animados que BitmapFactory no lee: ImageDecoder saca el primer cuadro, achicado. */
private fun decodeFirstFrame(bytes: ByteArray): android.graphics.Bitmap? {
    if (Build.VERSION.SDK_INT < 28) return null
    return runCatching {
        android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(java.nio.ByteBuffer.wrap(bytes))) { decoder, info, _ ->
            val scale = (160f / maxOf(info.size.width, info.size.height)).coerceAtMost(1f)
            decoder.setTargetSize((info.size.width * scale).toInt().coerceAtLeast(1), (info.size.height * scale).toInt().coerceAtLeast(1))
            decoder.allocator = android.graphics.ImageDecoder.ALLOCATOR_SOFTWARE
        }
    }.getOrNull()
}

@Composable
private fun Avatar(id: String, name: String, color: String, size: Dp, status: Boolean? = null) {
    val account = accountOf(id)
    val cacheDir = LocalContext.current.cacheDir
    LaunchedEffect(account) { if (account.isNotEmpty()) Avatars.load(cacheDir, account) }
    val image = Avatars.images[account]
    Box(Modifier.size(size)) {
        Box(Modifier.fillMaxSize().clip(CircleShape).background(parseColor(color)), contentAlignment = Alignment.Center) {
            if (image != null) {
                Image(image, null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
            } else {
                Text(name.take(1).uppercase(), color = Color.White, fontSize = (size.value * 0.42f).sp, fontWeight = FontWeight.SemiBold)
            }
        }
        if (status != null) {
            val dot = (size.value * 0.36f).dp
            Box(
                Modifier.align(Alignment.BottomEnd).offset(x = 2.dp, y = 2.dp).size(dot).clip(CircleShape)
                    .background(P.Surface1).padding(2.5.dp).clip(CircleShape)
                    .background(if (status) P.Online else P.TextTertiary),
            )
        }
    }
}

// ---------- Piezas ----------

@Composable
private fun Ico(@DrawableRes id: Int, tint: Color = P.TextTertiary, size: Dp = 20.dp, modifier: Modifier = Modifier) {
    Icon(painterResource(id), null, tint = tint, modifier = modifier.size(size))
}

private fun Modifier.panel(radius: Dp = 16.dp, color: Color = P.Surface1) =
    clip(RoundedCornerShape(radius)).background(color).border(1.dp, P.Line, RoundedCornerShape(radius))

/** El resplandor violeta del fondo de la PC (abajo a la izquierda). */
private fun Modifier.glow() = drawBehind {
    drawRect(P.Surface0)
    drawRect(
        Brush.radialGradient(
            listOf(P.Accent.copy(alpha = 0.20f), Color.Transparent),
            center = Offset(0f, size.height),
            radius = size.maxDimension * 0.75f,
        ),
    )
}

@Composable
private fun IconButton(
    @DrawableRes icon: Int,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    tint: Color = P.TextSecondary,
    background: Color = Color.Transparent,
    size: Dp = 40.dp,
    iconSize: Dp = 20.dp,
) {
    Box(
        modifier.size(size).clip(RoundedCornerShape(10.dp)).background(background).clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) { Ico(icon, tint, iconSize) }
}

@Composable
private fun Field(
    value: String,
    onChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    password: Boolean = false,
    keyboard: KeyboardOptions = KeyboardOptions.Default,
    actions: KeyboardActions = KeyboardActions.Default,
    singleLine: Boolean = true,
    trailing: @Composable (() -> Unit)? = null,
) {
    var focused by remember { mutableStateOf(false) }
    Row(
        modifier.clip(RoundedCornerShape(12.dp)).background(P.Surface2)
            .border(1.dp, if (focused) P.Accent.copy(alpha = 0.55f) else P.Line, RoundedCornerShape(12.dp))
            .padding(start = 14.dp, end = if (trailing != null) 4.dp else 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.weight(1f).padding(vertical = 13.dp)) {
            if (value.isEmpty()) Text(placeholder, color = P.TextTertiary, fontSize = 15.sp)
            BasicTextField(
                value = value, onValueChange = onChange, singleLine = singleLine, maxLines = if (singleLine) 1 else 5,
                textStyle = TextStyle(fontFamily = Geist, color = P.TextChat, fontSize = 15.sp),
                cursorBrush = SolidColor(P.Accent),
                visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
                keyboardOptions = keyboard, keyboardActions = actions,
                modifier = Modifier.fillMaxWidth().onFocusChanged { focused = it.isFocused },
            )
        }
        trailing?.invoke()
    }
}

@Composable
private fun PrimaryButton(text: String, onClick: () -> Unit, busy: Boolean = false, modifier: Modifier = Modifier) {
    Box(
        modifier.height(46.dp).clip(RoundedCornerShape(12.dp)).background(P.Accent).clickable(enabled = !busy, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        if (busy) CircularProgressIndicator(Modifier.size(20.dp), color = Color.White, strokeWidth = 2.dp)
        else Text(text, color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
    }
}

// ---------- Navegación ----------

private sealed interface Screen {
    data object Home : Screen
    data class Chat(val channelId: String) : Screen
    data object Stage : Screen
    data class Stream(val peerId: String) : Screen
}

@Composable
fun PelaRoot(pela: Pela) {
    Box(Modifier.fillMaxSize().glow()) {
        if (pela.account == null) LoginScreen(pela) else MainScreen(pela)
        val text = pela.notice
        if (text != null && pela.account != null) {
            LaunchedEffect(text) {
                delay(4000)
                if (pela.notice == text) pela.notice = null
            }
            Box(Modifier.fillMaxSize().navigationBarsPadding().padding(16.dp), contentAlignment = Alignment.BottomCenter) {
                Text(text, color = P.TextPrimary, fontSize = 14.sp, modifier = Modifier.panel(12.dp, P.Surface3).padding(horizontal = 14.dp, vertical = 11.dp))
            }
        }
    }
}

@Composable
private fun LoginScreen(pela: Pela) {
    var login by rememberSaveable { mutableStateOf("") }
    var password by rememberSaveable { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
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
    Box(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding().padding(20.dp), contentAlignment = Alignment.Center) {
        Column(Modifier.widthIn(max = 420.dp).fillMaxWidth().panel(18.dp).padding(24.dp)) {
            Text("Pelacord", fontSize = 26.sp, fontWeight = FontWeight.SemiBold)
            Text("Entrá con la misma cuenta que en la PC.", color = P.TextTertiary, fontSize = 14.sp, modifier = Modifier.padding(top = 4.dp, bottom = 22.dp))
            Text("Mail o usuario", color = P.TextSecondary, fontSize = 13.sp, fontWeight = FontWeight.Medium, modifier = Modifier.padding(bottom = 6.dp))
            Field(login, { login = it }, "vos@mail.com", Modifier.fillMaxWidth(),
                keyboard = KeyboardOptions(keyboardType = KeyboardType.Email, imeAction = ImeAction.Next))
            Text("Contraseña", color = P.TextSecondary, fontSize = 13.sp, fontWeight = FontWeight.Medium, modifier = Modifier.padding(top = 14.dp, bottom = 6.dp))
            Field(password, { password = it }, "Tu contraseña", Modifier.fillMaxWidth(), password = true,
                keyboard = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Go),
                actions = KeyboardActions(onGo = { submit() }))
            val shown = error ?: pela.notice
            if (shown != null) Text(shown, color = P.Danger, fontSize = 13.sp, modifier = Modifier.padding(top = 12.dp))
            PrimaryButton("Entrar", { submit() }, busy, Modifier.fillMaxWidth().padding(top = 20.dp))
        }
    }
}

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
    // Al entrar a un canal de voz se abre la pantalla de llamada (como en la PC). Si se corta
    // desde afuera (te desconectó otro), se vuelve al inicio.
    var lastVoice by remember { mutableStateOf(pela.voiceChannel) }
    LaunchedEffect(pela.voiceChannel) {
        val now = pela.voiceChannel
        if (now != null && now != lastVoice && screen == Screen.Home) screen = Screen.Stage
        if (now == null && (screen == Screen.Stage || screen is Screen.Stream)) screen = Screen.Home
        lastVoice = now
    }
    val goHome = {
        if (screen is Screen.Chat) pela.openChannel(null)
        screen = Screen.Home
    }
    BackHandler(enabled = screen != Screen.Home) {
        if (screen is Screen.Stream) screen = Screen.Stage else goHome()
    }

    when (val current = screen) {
        Screen.Home -> HomeScreen(
            pela,
            openChat = { pela.openChannel(it); screen = Screen.Chat(it) },
            openVoice = { channelId -> if (pela.voiceChannel == channelId) screen = Screen.Stage else join(channelId) },
            openStage = { screen = Screen.Stage },
        )
        is Screen.Chat -> ChatScreen(pela, current.channelId, onBack = goHome, openStage = { pela.openChannel(null); screen = Screen.Stage })
        Screen.Stage -> StageScreen(pela, onBack = { screen = Screen.Home }, watch = { screen = Screen.Stream(it) })
        is Screen.Stream -> StreamScreen(pela, current.peerId) { screen = Screen.Stage }
    }
}

// ---------- Inicio (la barra lateral de la PC) ----------

@Composable
private fun HomeScreen(pela: Pela, openChat: (String) -> Unit, openVoice: (String) -> Unit, openStage: () -> Unit) {
    var confirmLogout by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().padding(start = 22.dp, end = 16.dp, top = 14.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Pelacord", fontSize = 19.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            Row(
                Modifier.clip(RoundedCornerShape(99.dp)).background(P.Surface2).border(1.dp, P.Line, RoundedCornerShape(99.dp))
                    .padding(horizontal = 10.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.size(7.dp).clip(CircleShape).background(if (pela.connected) P.Online else P.TextTertiary))
                Text(if (pela.connected) "Conectado" else "Conectando", color = P.TextMuted, fontSize = 12.sp, modifier = Modifier.padding(start = 6.dp))
            }
        }
        val text = pela.channels.filter { it.type == "text" }
        val voice = pela.channels.filter { it.type == "voice" }
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp)) {
            item { SectionLabel("Canales de texto") }
            items(text, key = { it.id }) { channel ->
                val count = pela.unread[channel.id] ?: 0
                ChannelRow(lcIcon = R.drawable.lc_hash, name = channel.name, highlighted = count > 0, onClick = { openChat(channel.id) }) {
                    if (count > 0) Box(Modifier.size(8.dp).clip(CircleShape).background(P.Danger))
                }
            }
            item { SectionLabel("Canales de voz") }
            items(voice, key = { it.id }) { channel ->
                val inside = pela.voiceChannel == channel.id
                Column {
                    ChannelRow(
                        lcIcon = R.drawable.lc_volume_2, name = channel.name, highlighted = inside, iconTint = if (inside) P.Accent else P.TextTertiary,
                        selected = inside, onClick = { openVoice(channel.id) },
                    )
                    for (member in pela.callMembers(channel.id)) VoiceMemberRow(member) { if (inside) openStage() }
                }
            }
            item { Spacer(Modifier.height(12.dp)) }
        }
        Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (pela.voiceChannel != null) VoiceCard(pela, openStage)
            UserPanel(pela) { confirmLogout = true }
        }
    }
    if (confirmLogout) {
        AlertDialog(
            onDismissRequest = { confirmLogout = false },
            containerColor = P.Surface2,
            title = { Text("Cerrar sesión", fontWeight = FontWeight.SemiBold) },
            text = { Text("Vas a salir de tu cuenta en este celular.", color = P.TextSecondary) },
            confirmButton = { Text("Salir", color = P.Danger, fontWeight = FontWeight.SemiBold, modifier = Modifier.clickable { confirmLogout = false; pela.logout() }.padding(12.dp)) },
            dismissButton = { Text("Cancelar", color = P.TextSecondary, modifier = Modifier.clickable { confirmLogout = false }.padding(12.dp)) },
        )
    }
}

@Composable
private fun SectionLabel(text: String) {
    Text(text, color = P.TextTertiary, fontSize = 13.sp, fontWeight = FontWeight.Medium, modifier = Modifier.padding(start = 10.dp, top = 18.dp, bottom = 6.dp))
}

@Composable
private fun ChannelRow(
    @DrawableRes lcIcon: Int,
    name: String,
    highlighted: Boolean,
    onClick: () -> Unit,
    iconTint: Color = P.TextTertiary,
    selected: Boolean = false,
    trailing: @Composable () -> Unit = {},
) {
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(if (selected) P.Selected else Color.Transparent)
            .clickable(onClick = onClick).padding(horizontal = 10.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Ico(lcIcon, iconTint, 18.dp)
        Text(
            name, color = if (highlighted) P.TextPrimary else P.TextMuted, fontSize = 15.sp,
            fontWeight = if (highlighted) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f).padding(start = 10.dp),
        )
        trailing()
    }
}

@Composable
private fun LiveBadge() {
    Text("EN VIVO", color = Color.White, fontSize = 10.sp, fontWeight = FontWeight.Bold,
        modifier = Modifier.clip(RoundedCornerShape(5.dp)).background(P.Danger).padding(horizontal = 6.dp, vertical = 2.dp))
}

@Composable
private fun VoiceMemberRow(member: CallMember, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).clickable(onClick = onClick)
            .padding(start = 38.dp, end = 10.dp, top = 5.dp, bottom = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Avatar(member.id, member.label, member.color, 22.dp)
        Text(if (member.isMe) "Tú" else member.label, color = P.TextMuted, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).padding(start = 8.dp))
        if (member.sharing) LiveBadge()
        if (member.deafened) Ico(R.drawable.lc_headphone_off, P.TextTertiary, 15.dp, Modifier.padding(start = 6.dp))
        else if (member.muted) Ico(R.drawable.lc_mic_off, P.TextTertiary, 15.dp, Modifier.padding(start = 6.dp))
    }
}

@Composable
private fun ToggleButton(@DrawableRes icon: Int, active: Boolean, onClick: () -> Unit, modifier: Modifier) {
    IconButton(icon, onClick, modifier, tint = if (active) P.Danger else P.TextSecondary,
        background = if (active) P.Danger.copy(alpha = 0.14f) else P.Surface3, size = 38.dp, iconSize = 18.dp)
}

@Composable
private fun VoiceCard(pela: Pela, openStage: () -> Unit) {
    val channel = pela.channels.firstOrNull { it.id == pela.voiceChannel }
    val connecting = pela.remotes.any { it.state != "connected" }
    Column(Modifier.fillMaxWidth().panel(14.dp).clickable(onClick = openStage).padding(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Ico(R.drawable.lc_volume_2, P.Accent, 18.dp, Modifier.padding(start = 4.dp))
            Column(Modifier.weight(1f).padding(start = 10.dp)) {
                Text(channel?.name ?: "Voz", fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(if (connecting) "Conectando..." else "Conectado a la voz", color = if (connecting) P.TextTertiary else P.Online, fontSize = 12.sp)
            }
            IconButton(R.drawable.lc_phone_off, { pela.leaveVoice() }, tint = P.Danger, size = 36.dp, iconSize = 19.dp)
        }
        Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            val mod = Modifier.weight(1f)
            ToggleButton(if (pela.muted) R.drawable.lc_mic_off else R.drawable.lc_mic, pela.muted, { pela.mute(!pela.muted) }, mod)
            ToggleButton(if (pela.deafened) R.drawable.lc_headphone_off else R.drawable.lc_headphones, pela.deafened, { pela.deafen(!pela.deafened) }, mod)
            ToggleButton(if (pela.speaker) R.drawable.lc_volume_2 else R.drawable.lc_volume_x, false, { pela.toggleSpeaker() }, mod)
            ToggleButton(R.drawable.lc_maximize, false, openStage, mod)
        }
    }
}

@Composable
private fun UserPanel(pela: Pela, onLogout: () -> Unit) {
    val me = pela.account ?: return
    Row(Modifier.fillMaxWidth().panel(14.dp).padding(horizontal = 10.dp, vertical = 9.dp), verticalAlignment = Alignment.CenterVertically) {
        Avatar(me.id, me.username, me.color, 34.dp, status = pela.connected)
        Column(Modifier.weight(1f).padding(start = 10.dp)) {
            Text(me.username, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(if (pela.connected) "En línea" else "Conectando", color = P.TextTertiary, fontSize = 12.sp)
        }
        IconButton(R.drawable.lc_log_out, onLogout, tint = P.TextTertiary, size = 36.dp, iconSize = 19.dp)
    }
}

// ---------- Chat ----------

private val locale = Locale.forLanguageTag("es-AR")
private val hourFormat = SimpleDateFormat("HH:mm", locale)
private val dayFormat = SimpleDateFormat("d 'de' MMMM 'de' yyyy", locale)

private fun dayKey(millis: Long): Int {
    val c = Calendar.getInstance().apply { timeInMillis = millis }
    return c.get(Calendar.YEAR) * 1000 + c.get(Calendar.DAY_OF_YEAR)
}

private fun dayLabel(millis: Long): String {
    val now = System.currentTimeMillis()
    return when (dayKey(millis)) {
        dayKey(now) -> "Hoy"
        dayKey(now - 86_400_000) -> "Ayer"
        else -> dayFormat.format(Date(millis))
    }
}

/** Como en la PC: "Hoy a las 18:06", "Ayer a las 01:07", "3 de diciembre de 2026 a las 21:39". */
private fun stamp(millis: Long) = "${dayLabel(millis)} a las ${hourFormat.format(Date(millis))}"

@Composable
private fun ChatScreen(pela: Pela, channelId: String, onBack: () -> Unit, openStage: () -> Unit) {
    val channel = pela.channels.firstOrNull { it.id == channelId }
    val list = pela.messages[channelId].orEmpty()
    var draft by rememberSaveable(channelId) { mutableStateOf("") }
    val state = rememberLazyListState()
    LaunchedEffect(list.size) { if (list.isNotEmpty()) state.scrollToItem(list.size - 1) }
    val send = {
        if (draft.isNotBlank()) {
            pela.send(channelId, draft)
            draft = ""
        }
    }

    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding().padding(8.dp).panel(18.dp)) {
        Row(Modifier.fillMaxWidth().height(54.dp).padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(R.drawable.lc_arrow_left, onBack, tint = P.TextSecondary)
            Ico(R.drawable.lc_hash, P.TextTertiary, 19.dp, Modifier.padding(start = 2.dp))
            Text(channel?.name ?: "canal", fontWeight = FontWeight.SemiBold, fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(start = 6.dp))
            if (pela.voiceChannel != null) IconButton(R.drawable.lc_volume_2, openStage, tint = P.Accent)
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(P.Line))
        Box(Modifier.weight(1f)) {
            if (list.isEmpty()) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    if (pela.loadingHistory) CircularProgressIndicator(color = P.Accent, strokeWidth = 2.dp, modifier = Modifier.size(26.dp))
                    else Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Text("Te damos la bienvenida a #${channel?.name ?: ""}", fontWeight = FontWeight.SemiBold, fontSize = 17.sp)
                        Text("Este es el comienzo del canal.", color = P.TextTertiary, fontSize = 14.sp, modifier = Modifier.padding(top = 4.dp))
                    }
                }
            }
            LazyColumn(Modifier.fillMaxSize(), state = state, contentPadding = PaddingValues(top = 6.dp, bottom = 10.dp)) {
                items(list.size, key = { list[it].id }) { index ->
                    val message = list[index]
                    val previous = list.getOrNull(index - 1)
                    val newDay = previous == null || dayKey(previous.createdAt) != dayKey(message.createdAt)
                    Column {
                        if (newDay) DaySeparator(dayLabel(message.createdAt))
                        val grouped = !newDay && previous != null && previous.authorId == message.authorId && message.createdAt - previous.createdAt < 7 * 60_000
                        MessageRow(message, grouped)
                    }
                }
            }
        }
        Field(
            draft, { draft = it }, "Escribí en #${channel?.name ?: ""}",
            Modifier.fillMaxWidth().padding(10.dp), singleLine = false,
            keyboard = KeyboardOptions(imeAction = ImeAction.Send), actions = KeyboardActions(onSend = { send() }),
            trailing = { IconButton(R.drawable.lc_send_horizontal, { send() }, tint = if (draft.isNotBlank()) P.Accent else P.TextTertiary, size = 38.dp) },
        )
    }
}

@Composable
private fun DaySeparator(label: String) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f).height(1.dp).background(P.Line))
        Text(label, color = P.TextTertiary, fontSize = 12.sp, fontWeight = FontWeight.Medium, modifier = Modifier.padding(horizontal = 10.dp))
        Box(Modifier.weight(1f).height(1.dp).background(P.Line))
    }
}

private fun sizeLabel(bytes: Long): String = when {
    bytes >= 1_048_576 -> String.format(locale, "%.1f MB", bytes / 1_048_576.0)
    bytes >= 1024 -> String.format(locale, "%.1f KB", bytes / 1024.0)
    else -> "$bytes B"
}

@Composable
private fun MessageRow(message: Msg, grouped: Boolean) {
    val attachments = message.raw?.optJSONArray("attachments")
    Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, top = if (grouped) 2.dp else 14.dp)) {
        if (grouped) Spacer(Modifier.width(40.dp)) else Avatar(message.authorId, message.authorName.ifEmpty { "?" }, message.authorColor, 40.dp)
        Column(Modifier.weight(1f).padding(start = 12.dp)) {
            if (!grouped) {
                Row(verticalAlignment = Alignment.Bottom) {
                    Text(message.authorName.ifEmpty { "Alguien" }, fontWeight = FontWeight.SemiBold, fontSize = 15.sp,
                        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                    Text(stamp(message.createdAt), color = P.TextTertiary, fontSize = 11.5.sp, maxLines = 1,
                        modifier = Modifier.padding(start = 8.dp, bottom = 1.dp))
                }
            }
            if (message.content.isNotEmpty()) {
                Text(
                    message.content + if (message.edited) " (editado)" else "",
                    color = P.TextChat, fontSize = 15.sp, lineHeight = 21.sp, modifier = Modifier.padding(top = if (grouped) 0.dp else 2.dp),
                )
            }
            if (attachments != null) {
                for (i in 0 until attachments.length()) {
                    val item = attachments.optJSONObject(i) ?: continue
                    val name = item.optString("name").ifEmpty { "archivo" }
                    val type = item.optString("type").ifEmpty { item.optString("mimeType") }
                    val extension = name.substringAfterLast('.', "").lowercase()
                    val (icon, kind) = when {
                        type.startsWith("image") || extension in setOf("png", "jpg", "jpeg", "gif", "webp") -> R.drawable.lc_image to "Imagen"
                        type.startsWith("audio") || extension in setOf("mp3", "ogg", "wav", "m4a", "opus") -> R.drawable.lc_music to "Audio"
                        else -> R.drawable.lc_file to "Archivo"
                    }
                    val size = item.optLong("size")
                    Row(
                        Modifier.padding(top = 6.dp).widthIn(max = 300.dp).panel(12.dp, P.Surface2).padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Box(Modifier.size(36.dp).clip(RoundedCornerShape(9.dp)).background(P.Accent.copy(alpha = 0.14f)), contentAlignment = Alignment.Center) {
                            Ico(icon, P.Accent, 18.dp)
                        }
                        Column(Modifier.padding(start = 10.dp)) {
                            Text(name, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(if (size > 0) "$kind · ${sizeLabel(size)}" else kind, color = P.TextTertiary, fontSize = 12.sp)
                        }
                    }
                }
            }
        }
    }
}

// ---------- Llamada (como la pantalla de llamada de la PC) ----------

@Composable
private fun StageScreen(pela: Pela, onBack: () -> Unit, watch: (String) -> Unit) {
    val channelId = pela.voiceChannel ?: return
    val channel = pela.channels.firstOrNull { it.id == channelId }
    val members = pela.callMembers(channelId)
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) { while (true) { now = System.currentTimeMillis(); delay(1000) } }
    val elapsed = ((now - (pela.callStartedAt ?: now)) / 1000).coerceAtLeast(0)
    val clock = String.format(locale, "%02d:%02d", elapsed / 60, elapsed % 60)
    val states = pela.remotes.associate { it.peerId to it.state }

    Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().padding(8.dp).panel(18.dp)) {
        Row(Modifier.fillMaxWidth().padding(start = 6.dp, end = 10.dp, top = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(R.drawable.lc_arrow_left, onBack, tint = P.TextSecondary)
            Column(Modifier.weight(1f).padding(start = 4.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Ico(R.drawable.lc_volume_2, P.TextSecondary, 17.dp)
                    Text(channel?.name ?: "Voz", fontWeight = FontWeight.SemiBold, fontSize = 16.sp, modifier = Modifier.padding(start = 6.dp))
                }
                Text(
                    (if (members.size <= 1) "Estás solo en el canal" else "${members.size} personas") + " · $clock",
                    color = P.TextTertiary, fontSize = 12.sp, modifier = Modifier.padding(top = 1.dp),
                )
            }
        }
        LazyVerticalGrid(
            columns = GridCells.Fixed(if (members.size <= 2) 1 else 2),
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterVertically),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            items(members, key = { it.id }) { member ->
                val waiting = !member.isMe && states[member.id] != null && states[member.id] != "connected"
                Tile(member, waiting, if (members.size <= 2) 16f / 10f else 1f) { if (member.sharing) watch(member.id) }
            }
        }
        Row(
            Modifier.fillMaxWidth().padding(bottom = 16.dp, top = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(Modifier.panel(14.dp, P.Surface2).padding(5.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                StageButton(if (pela.muted) R.drawable.lc_mic_off else R.drawable.lc_mic, pela.muted) { pela.mute(!pela.muted) }
                StageButton(if (pela.deafened) R.drawable.lc_headphone_off else R.drawable.lc_headphones, pela.deafened) { pela.deafen(!pela.deafened) }
            }
            Row(Modifier.panel(14.dp, P.Surface2).padding(5.dp)) {
                StageButton(if (pela.speaker) R.drawable.lc_volume_2 else R.drawable.lc_volume_x, false) { pela.toggleSpeaker() }
            }
            Box(
                Modifier.height(54.dp).width(76.dp).clip(RoundedCornerShape(14.dp)).background(P.Danger).clickable { pela.leaveVoice() },
                contentAlignment = Alignment.Center,
            ) { Ico(R.drawable.lc_phone_off, Color.White, 22.dp) }
        }
    }
}

@Composable
private fun StageButton(@DrawableRes icon: Int, active: Boolean, onClick: () -> Unit) {
    IconButton(icon, onClick, tint = if (active) P.Danger else P.TextPrimary, background = if (active) P.Danger.copy(alpha = 0.14f) else Color.Transparent, size = 44.dp, iconSize = 21.dp)
}

@Composable
private fun Tile(member: CallMember, waiting: Boolean, ratio: Float, onClick: () -> Unit) {
    val base = parseColor(member.color)
    Box(
        Modifier.fillMaxWidth().aspectRatio(ratio).clip(RoundedCornerShape(14.dp))
            .background(base.copy(alpha = 0.42f).compositeOver(P.Surface2))
            .border(1.dp, P.Line, RoundedCornerShape(14.dp))
            .clickable(enabled = member.sharing, onClick = onClick),
    ) {
        Box(Modifier.align(Alignment.Center)) { Avatar(member.id, member.label, member.color, if (ratio > 1.2f) 76.dp else 60.dp) }
        TileChip(Modifier.align(Alignment.BottomStart).padding(8.dp)) {
            if (member.deafened) Ico(R.drawable.lc_headphone_off, P.Danger, 13.dp, Modifier.padding(end = 4.dp))
            else if (member.muted) Ico(R.drawable.lc_mic_off, P.Danger, 13.dp, Modifier.padding(end = 4.dp))
            Text(if (member.isMe) "${member.label} (vos)" else member.label, color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (member.sharing) {
            Box(Modifier.align(Alignment.TopStart).padding(8.dp)) { LiveBadge() }
            TileChip(Modifier.align(Alignment.TopEnd).padding(8.dp)) {
                Ico(R.drawable.lc_monitor, Color.White, 13.dp, Modifier.padding(end = 4.dp))
                Text("Ver", color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            }
        } else if (waiting) {
            Text("Conectando...", color = P.TextSecondary, fontSize = 12.sp, modifier = Modifier.align(Alignment.TopEnd).padding(10.dp))
        }
    }
}

@Composable
private fun TileChip(modifier: Modifier, content: @Composable () -> Unit) {
    Row(
        modifier.clip(RoundedCornerShape(7.dp)).background(Color.Black.copy(alpha = 0.55f)).padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) { content() }
}

// ---------- Transmisión ----------

@Composable
private fun StreamScreen(pela: Pela, peerId: String, onBack: () -> Unit) {
    val remote = pela.remotes.firstOrNull { it.peerId == peerId }
    val member = pela.voiceChannel?.let { channel -> pela.callMembers(channel).firstOrNull { it.id == peerId } }
    val track = remote?.video
    var chrome by remember { mutableStateOf(true) }
    Box(
        Modifier.fillMaxSize().background(Color.Black)
            .clickable(interactionSource = remember { MutableInteractionSource() }, indication = null) { chrome = !chrome },
    ) {
        if (member?.sharing == true && track != null) {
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
                Text(if (member?.sharing == true) "Esperando la imagen..." else "No está transmitiendo.", color = P.TextTertiary)
            }
        }
        if (chrome) {
            Row(
                Modifier.fillMaxWidth().background(Brush.verticalGradient(listOf(Color.Black.copy(alpha = 0.75f), Color.Transparent)))
                    .statusBarsPadding().padding(horizontal = 8.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(R.drawable.lc_arrow_left, onBack, tint = Color.White)
                if (member != null) Avatar(member.id, member.label, member.color, 26.dp)
                Text("Pantalla de ${member?.label ?: "alguien"}", color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = 15.sp,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f).padding(start = 8.dp))
                if (member?.sharing == true) LiveBadge()
            }
            if (remote?.hasScreenAudio == true) {
                Row(
                    Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(16.dp).widthIn(max = 420.dp).fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp)).background(P.Surface1.copy(alpha = 0.92f)).border(1.dp, P.Line, RoundedCornerShape(14.dp))
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(if (pela.screenAudio > 0) R.drawable.lc_volume_2 else R.drawable.lc_volume_x,
                        { pela.setScreenAudioVolume(if (pela.screenAudio > 0) 0.0 else 1.0) }, tint = P.TextPrimary)
                    Slider(
                        value = pela.screenAudio.toFloat(), onValueChange = { pela.setScreenAudioVolume(it.toDouble()) },
                        colors = SliderDefaults.colors(thumbColor = Color.White, activeTrackColor = P.Accent, inactiveTrackColor = P.Surface4),
                        modifier = Modifier.weight(1f).padding(end = 12.dp),
                    )
                }
            }
        }
    }
}
