package app.tessera.personal

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name="SyncLaunch")
class SyncLaunchPlugin : Plugin() {
    @PluginMethod fun quiet(call:PluginCall){
        activity.runOnUiThread {
            val quick=activity as? QuickSyncActivity
            call.resolve(JSObject().put("enabled",quick?.prepare()==true))
        }
    }

    @PluginMethod fun report(call:PluginCall){
        val message=call.getString("message") ?: ""
        if(message.length>1024 || message.any { it.isISOControl() }){
            call.reject("invalidSyncReport")
            return
        }
        activity.runOnUiThread {
            (activity as? QuickSyncActivity)?.complete(message)
            call.resolve()
        }
    }
}
