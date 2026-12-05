package com.pelacord.mobile

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

val SERVER_URL: String = BuildConfig.SERVER_URL

/** Proyecto de Firebase del grupo (los mismos identificadores públicos que usa la PC). */
private const val FIREBASE_KEY = "AIzaSyDfCtn6kEKkSvfgI6ZC36zhD-URSOf8JX4"
private const val FIRESTORE = "https://firestore.googleapis.com/v1/projects/pelacord-927e4/databases/(default)/documents"

private val JSON_TYPE = "application/json; charset=utf-8".toMediaType()

val http: OkHttpClient = OkHttpClient.Builder()
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(20, TimeUnit.SECONDS)
    .pingInterval(20, TimeUnit.SECONDS)
    .build()

class ApiError(message: String, val status: Int = 0) : Exception(message)

data class Account(val id: String, val username: String, val color: String, val token: String)

data class Channel(val id: String, val type: String, val name: String, val category: String)

data class Msg(
    val id: String,
    val channelId: String,
    val authorId: String,
    val authorName: String,
    val authorColor: String,
    val content: String,
    val createdAt: Long,
    val updatedAt: Long,
    val deleted: Boolean = false,
    /** Lo que vino de la PC tal cual (adjuntos incluidos): se reenvía sin perder nada. */
    val raw: JSONObject? = null,
) {
    val edited get() = updatedAt > createdAt

    /** El registro del log de mensajes, igual que en src/lib/messageLog.ts. */
    fun toRecord(): JSONObject {
        val message = raw?.let { JSONObject(it.toString()) } ?: JSONObject().put("attachments", JSONArray())
        message.put("id", id).put("channelId", channelId).put("authorId", authorId)
            .put("authorName", authorName).put("authorColor", authorColor)
            .put("content", content).put("createdAt", createdAt)
        val record = JSONObject().put("message", message).put("updatedAt", updatedAt)
        if (deleted) record.put("deleted", true)
        return record
    }

    companion object {
        fun fromRecord(record: JSONObject): Msg? {
            val message = record.optJSONObject("message") ?: return null
            val id = message.optString("id").ifEmpty { return null }
            val channelId = message.optString("channelId").ifEmpty { return null }
            val createdAt = message.optLong("createdAt")
            return Msg(
                id = id,
                channelId = channelId,
                authorId = message.optString("authorId"),
                authorName = message.optString("authorName"),
                authorColor = message.optString("authorColor"),
                content = message.optString("content"),
                createdAt = createdAt,
                updatedAt = record.optLong("updatedAt", createdAt),
                deleted = record.optBoolean("deleted"),
                raw = message,
            )
        }
    }
}

private suspend fun call(request: Request): Pair<Int, String> = withContext(Dispatchers.IO) {
    try {
        http.newCall(request).execute().use { response -> response.code to (response.body.string()) }
    } catch (error: IOException) {
        throw ApiError("Sin conexión con el servidor")
    }
}

/** Cuentas, TURN: el servidor de PelaCord. */
object Server {
    suspend fun login(login: String, password: String): Account {
        val body = JSONObject().put("login", login).put("password", password).toString()
        val (status, text) = call(Request.Builder().url("$SERVER_URL/account/login").post(body.toRequestBody(JSON_TYPE)).build())
        val value = runCatching { JSONObject(text) }.getOrDefault(JSONObject())
        if (status != 200) throw ApiError(value.optString("error").ifEmpty { "El servidor respondió $status" }, status)
        return Account(value.getString("id"), value.getString("username"), value.optString("color"), value.getString("token"))
    }

    /** Revisa que la sesión guardada siga viva. Devuelve null si el servidor la rechazó. */
    suspend fun me(token: String): Boolean? {
        val (status, _) = try {
            call(Request.Builder().url("$SERVER_URL/account/me").header("Authorization", "Bearer $token").build())
        } catch (error: ApiError) {
            return null
        }
        return status == 200
    }

    suspend fun logout(token: String) {
        runCatching {
            call(Request.Builder().url("$SERVER_URL/account/logout").header("Authorization", "Bearer $token")
                .post("{}".toRequestBody(JSON_TYPE)).build())
        }
    }

    /** Servidores ICE (STUN y TURN de coturn) para la llamada. */
    suspend fun iceServers(token: String): JSONArray {
        val (status, text) = call(Request.Builder().url("$SERVER_URL/turn").header("Authorization", "Bearer $token").build())
        if (status != 200) return JSONArray()
        return runCatching { JSONObject(text).optJSONArray("iceServers") }.getOrNull() ?: JSONArray()
    }
}

/** La réplica del chat en Firestore (sólo REST, sin el SDK de Firebase: es mucho más liviano). */
object Cloud {
    private fun numberOf(field: JSONObject?): Long {
        if (field == null) return 0
        if (field.has("integerValue")) return field.optString("integerValue").toLongOrNull() ?: 0
        if (field.has("doubleValue")) return field.optDouble("doubleValue").toLong()
        return 0
    }

    private fun stringOf(field: JSONObject?) = field?.optString("stringValue") ?: ""

    private fun valueOf(field: JSONObject?): Any? {
        if (field == null) return null
        return when {
            field.has("stringValue") -> field.getString("stringValue")
            field.has("integerValue") -> field.optString("integerValue").toLongOrNull()
            field.has("doubleValue") -> field.getDouble("doubleValue")
            field.has("booleanValue") -> field.getBoolean("booleanValue")
            field.has("arrayValue") -> JSONArray().apply {
                val values = field.getJSONObject("arrayValue").optJSONArray("values") ?: JSONArray()
                for (i in 0 until values.length()) put(valueOf(values.getJSONObject(i)))
            }
            field.has("mapValue") -> JSONObject().apply {
                val fields = field.getJSONObject("mapValue").optJSONObject("fields") ?: JSONObject()
                for (key in fields.keys()) put(key, valueOf(fields.getJSONObject(key)))
            }
            else -> null
        }
    }

    suspend fun channels(): List<Channel> {
        val (status, text) = call(Request.Builder().url("$FIRESTORE/channels?pageSize=200&key=$FIREBASE_KEY").build())
        if (status != 200) throw ApiError("No se pudo leer la lista de canales ($status)", status)
        val documents = JSONObject(text).optJSONArray("documents") ?: JSONArray()
        return (0 until documents.length()).map { documents.getJSONObject(it) }.map { document ->
            val fields = document.optJSONObject("fields") ?: JSONObject()
            Channel(
                id = document.getString("name").substringAfterLast('/'),
                type = stringOf(fields.optJSONObject("type")),
                name = stringOf(fields.optJSONObject("name")),
                category = stringOf(fields.optJSONObject("category")),
            )
        }
    }

    /**
     * Los mensajes de un canal. Sin `after`: los últimos `limit`. Con `after`: los creados después
     * (para completar lo que pasó mientras la app estaba cerrada).
     */
    suspend fun messages(channelId: String, after: Long? = null, limit: Int = 150): List<Msg> {
        val query = JSONObject()
            .put("from", JSONArray().put(JSONObject().put("collectionId", "items")))
            .put("orderBy", JSONArray().put(JSONObject()
                .put("field", JSONObject().put("fieldPath", "createdAt"))
                .put("direction", if (after == null) "DESCENDING" else "ASCENDING")))
            .put("limit", limit)
        if (after != null) {
            query.put("where", JSONObject().put("fieldFilter", JSONObject()
                .put("field", JSONObject().put("fieldPath", "createdAt"))
                .put("op", "GREATER_THAN")
                .put("value", JSONObject().put("integerValue", after.toString()))))
        }
        val url = "$FIRESTORE/messages/${URLEncoder.encode(channelId, "UTF-8")}:runQuery?key=$FIREBASE_KEY"
        val body = JSONObject().put("structuredQuery", query).toString()
        val (status, text) = call(Request.Builder().url(url).post(body.toRequestBody(JSON_TYPE)).build())
        if (status != 200) throw ApiError("No se pudieron leer los mensajes ($status)", status)
        val rows = JSONArray(text)
        val result = mutableListOf<Msg>()
        for (i in 0 until rows.length()) {
            val document = rows.getJSONObject(i).optJSONObject("document") ?: continue
            val fields = document.optJSONObject("fields") ?: JSONObject()
            val createdAt = numberOf(fields.optJSONObject("createdAt"))
            val updatedAt = numberOf(fields.optJSONObject("updatedAt")).takeIf { it > 0 } ?: createdAt
            val id = document.getString("name").substringAfterLast('/')
            val raw = JSONObject().put("id", id).put("channelId", channelId)
                .put("attachments", valueOf(fields.optJSONObject("attachments")) ?: JSONArray())
            result += Msg(
                id = id,
                channelId = channelId,
                authorId = stringOf(fields.optJSONObject("authorId")),
                authorName = stringOf(fields.optJSONObject("authorName")),
                authorColor = stringOf(fields.optJSONObject("authorColor")),
                content = stringOf(fields.optJSONObject("content")),
                createdAt = createdAt,
                updatedAt = updatedAt,
                deleted = fields.optJSONObject("deleted")?.optBoolean("booleanValue") == true,
                raw = raw,
            )
        }
        return result
    }

    /** Guarda un mensaje propio (igual que putRecord en src/lib/remote.ts). */
    suspend fun put(message: Msg) {
        fun str(value: String) = JSONObject().put("stringValue", value)
        fun int(value: Long) = JSONObject().put("integerValue", value.toString())
        val fields = JSONObject()
            .put("authorId", str(message.authorId))
            .put("authorName", str(message.authorName))
            .put("authorColor", str(message.authorColor))
            .put("content", str(message.content))
            .put("createdAt", int(message.createdAt))
            .put("attachments", JSONObject().put("arrayValue", JSONObject()))
            .put("updatedAt", int(message.updatedAt))
        if (message.deleted) fields.put("deleted", JSONObject().put("booleanValue", true))
        val url = "$FIRESTORE/messages/${URLEncoder.encode(message.channelId, "UTF-8")}/items/${URLEncoder.encode(message.id, "UTF-8")}?key=$FIREBASE_KEY"
        val (status, _) = call(Request.Builder().url(url).patch(JSONObject().put("fields", fields).toString().toRequestBody(JSON_TYPE)).build())
        if (status != 200) throw ApiError("No se pudo guardar el mensaje ($status)", status)
    }
}
