package app.tessera.personal

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "WorkspaceFolder")
class WorkspaceFolderPlugin : Plugin() {
    private val settings get() = context.getSharedPreferences("workspace-folder", Context.MODE_PRIVATE)
    private val resolver get() = context.contentResolver
    private val access = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION

    private val worker = java.util.concurrent.Executors.newSingleThreadExecutor()
    @PluginMethod fun io(call: PluginCall) {
        worker.execute {
            try {
                val tree = Uri.parse(requireNotNull(settings.getString("tree", null)))
                val result = WorkspaceDocuments(context,tree).run(requireNotNull(call.getString("op")),
                    call.getString("path") ?: "",call.getString("data"),call.getString("expected"))
                call.resolve(JSObject().put("value",result))
            } catch (_:Exception) { call.reject("workspaceUnavailable") }
        }
    }
    override fun handleOnDestroy() { worker.shutdown(); super.handleOnDestroy() }

    @PluginMethod fun apps(call:PluginCall) {
        val manager=context.packageManager
        val query=Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val rows=org.json.JSONArray()
        manager.queryIntentActivities(query,0).distinctBy { it.activityInfo.packageName }
            .sortedBy { it.loadLabel(manager).toString() }.forEach {
                if(it.activityInfo.packageName!=context.packageName)rows.put(JSObject()
                    .put("id",it.activityInfo.packageName).put("label",it.loadLabel(manager).toString()))
            }
        call.resolve(JSObject().put("apps",rows))
    }
    @PluginMethod fun launch(call:PluginCall) {
        val intent=context.packageManager.getLaunchIntentForPackage(call.getString("id") ?: "")
        if(intent==null){call.reject("appUnavailable");return}
        try{activity.startActivity(intent);call.resolve()}catch(_:Exception){call.reject("appUnavailable")}
    }
    @PluginMethod fun finish(call:PluginCall){call.resolve();activity.runOnUiThread { activity.finish() }}

    private fun folder(uri: Uri): JSObject {
        require(uri.authority == "com.android.externalstorage.documents")
        val id = DocumentsContract.getTreeDocumentId(uri)
        require(id.startsWith("primary:"))
        val root = DocumentsContract.buildDocumentUriUsingTree(uri, id)
        val col = DocumentsContract.Document.COLUMN_DISPLAY_NAME
        val name = resolver.query(root, arrayOf(col), null, null, null)?.use {
            require(it.moveToFirst())
            it.getString(0)
        } ?: error("Unavailable")
        return JSObject().put("name", name).put("path", id.substringAfter(':'))
    }

    @PluginMethod fun current(call: PluginCall) {
        val saved = settings.getString("tree", null)
        if (saved == null) { call.resolve(JSObject()); return }
        try {
            val uri = Uri.parse(saved)
            require(resolver.persistedUriPermissions.any { it.uri == uri && it.isReadPermission && it.isWritePermission })
            call.resolve(folder(uri))
        } catch (_: Exception) { call.reject("folderUnavailable") }
    }

    @PluginMethod fun choose(call: PluginCall) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            putExtra(Intent.EXTRA_LOCAL_ONLY, true)
            addFlags(access or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        startActivityForResult(call, intent, "chosen")
    }

    @ActivityCallback private fun chosen(call: PluginCall?, result: ActivityResult) {
        if (call == null) return
        if (result.resultCode != Activity.RESULT_OK) { call.resolve(JSObject().put("cancelled", true)); return }
        val old = settings.getString("tree", null)
        try {
            val intent = requireNotNull(result.data)
            val uri = requireNotNull(intent.data)
            val selected = folder(uri)
            require((intent.flags and access) == access)
            resolver.takePersistableUriPermission(uri, access)
            if (!settings.edit().putString("tree", uri.toString()).commit()) {
                if (old != uri.toString()) resolver.releasePersistableUriPermission(uri, access)
                error("Save failed")
            }
            if (old != null && old != uri.toString()) {
                runCatching { resolver.releasePersistableUriPermission(Uri.parse(old), access) }
            }
            call.resolve(selected)
        } catch (_: Exception) { call.reject("folderUnavailable") }
    }
}
