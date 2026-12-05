package app.tessera.personal

import android.Manifest
import android.content.Intent
import android.os.Build
import android.view.WindowManager
import androidx.core.app.NotificationManagerCompat

class QuickSyncActivity : MainActivity() {
    private var running=false

    override fun setTheme(resid:Int){
        super.setTheme(R.style.AppTheme_QuickSync)
    }

    fun prepare():Boolean {
        if(!NotificationManagerCompat.from(this).areNotificationsEnabled()){
            if(Build.VERSION.SDK_INT>=33 &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=android.content.pm.PackageManager.PERMISSION_GRANTED){
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS),1)
            }
            return false
        }
        return try{
            checkNotNull(startService(Intent(this,SyncForegroundService::class.java)))
            running=true
            window.attributes=window.attributes.apply { alpha=0f }
            window.addFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE)
            true
        }catch(_:RuntimeException){false}
    }

    fun complete(message:String){
        val displayed=SyncForegroundService.report(this,message)
        stopExchange()
        if(displayed) finish()
        else{
            window.clearFlags(WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE)
            window.attributes=window.attributes.apply { alpha=1f }
        }
    }

    private fun stopExchange(){
        if(running)stopService(Intent(this,SyncForegroundService::class.java))
        running=false
    }

    override fun onDestroy(){
        stopExchange()
        super.onDestroy()
    }
}
