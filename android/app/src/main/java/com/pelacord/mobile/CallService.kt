package com.pelacord.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Mantiene viva la llamada con la pantalla apagada o la app en segundo plano: Android sólo deja
 * usar el micrófono desde atrás a un servicio en primer plano con su notificación.
 */
class CallService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("llamada", "Llamada", NotificationManager.IMPORTANCE_LOW))
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(this, "llamada")
            .setSmallIcon(R.drawable.ic_call)
            .setContentTitle("PelaCord")
            .setContentText("En la llamada")
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= 30) {
            startForeground(1, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        } else {
            startForeground(1, notification)
        }
        return START_NOT_STICKY
    }

    /** La sacaron de recientes: se sale de la llamada en vez de dejar el micrófono abierto. */
    override fun onTaskRemoved(rootIntent: Intent?) {
        (application as PelaApp).pela.leaveVoice()
        stopSelf()
    }
}
