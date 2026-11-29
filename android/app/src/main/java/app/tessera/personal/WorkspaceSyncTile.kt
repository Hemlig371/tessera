package app.tessera.personal

import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

class WorkspaceSyncTile : TileService() {
    override fun onStartListening(){
        super.onStartListening()
        qsTile?.apply {
            state=Tile.STATE_INACTIVE
            updateTile()
        }
    }

    override fun onClick(){
        super.onClick()
        unlockAndRun {
            val intent=Intent(this,QuickSyncActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            if(Build.VERSION.SDK_INT>=34){
                startActivityAndCollapse(PendingIntent.getActivity(this,0,intent,PendingIntent.FLAG_IMMUTABLE))
            }else{
                @Suppress("DEPRECATION")
                startActivityAndCollapse(intent)
            }
        }
    }
}
