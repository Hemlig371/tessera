package app.tessera.personal

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat

class SyncForegroundService : Service() {
    override fun onBind(intent:Intent?):IBinder?=null

    override fun onStartCommand(intent:Intent?,flags:Int,startId:Int):Int {
        startForeground(PROGRESS,notification(this,"Идёт синхронизация",true))
        return START_NOT_STICKY
    }

    companion object {
        private const val CHANNEL="workspace-sync"
        private const val PROGRESS=21
        private const val RESULT=22

        private fun notification(context:Context,message:String,ongoing:Boolean):Notification {
            val manager=context.getSystemService(NotificationManager::class.java)
            if(Build.VERSION.SDK_INT>=26){
                manager.createNotificationChannel(NotificationChannel(CHANNEL,"Синхронизация",NotificationManager.IMPORTANCE_DEFAULT))
            }
            val open=PendingIntent.getActivity(context,1,Intent(context,MainActivity::class.java),PendingIntent.FLAG_IMMUTABLE)
            return NotificationCompat.Builder(context,CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("Tessera")
                .setContentText(message)
                .setStyle(NotificationCompat.BigTextStyle().bigText(message))
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setOnlyAlertOnce(true)
                .setOngoing(ongoing)
                .setAutoCancel(!ongoing)
                .setContentIntent(open)
                .build()
        }

        fun report(context:Context,message:String):Boolean {
            val manager=context.getSystemService(NotificationManager::class.java)
            if(!manager.areNotificationsEnabled())return false
            val result=notification(context,message,false)
            if(Build.VERSION.SDK_INT>=26 && manager.getNotificationChannel(CHANNEL).importance==NotificationManager.IMPORTANCE_NONE)return false
            return try{manager.notify(RESULT,result);true}catch(_:SecurityException){false}
        }
    }
}
