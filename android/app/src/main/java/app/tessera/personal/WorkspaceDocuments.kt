package app.tessera.personal

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract as D
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.UUID

internal class WorkspaceDocuments(private val context:Context, private val tree:Uri) {
    private val resolver = context.contentResolver
    private val root = D.buildDocumentUriUsingTree(tree,D.getTreeDocumentId(tree))
    private val log = context.getSharedPreferences("workspace-replacement",Context.MODE_PRIVATE)
    private val directory = D.Document.MIME_TYPE_DIR
    private data class Entry(val uri:Uri,val name:String,val dir:Boolean,val size:Long,val time:Long)
    private fun children(parent:Uri):List<Entry> {
        val rows=mutableListOf<Entry>()
        val listing=D.buildChildDocumentsUriUsingTree(tree,D.getDocumentId(parent))
        val columns=arrayOf(D.Document.COLUMN_DOCUMENT_ID,D.Document.COLUMN_DISPLAY_NAME,D.Document.COLUMN_MIME_TYPE,D.Document.COLUMN_SIZE,D.Document.COLUMN_LAST_MODIFIED)
        requireNotNull(resolver.query(listing,columns,null,null,null)).use { c ->
            while(c.moveToNext()) rows.add(Entry(D.buildDocumentUriUsingTree(tree,c.getString(0)),c.getString(1),c.getString(2)==directory,c.getLong(3),c.getLong(4)))
            check(c.extras.getString(D.EXTRA_ERROR)==null && !c.extras.getBoolean(D.EXTRA_LOADING))
        }
        return rows
    }
    private fun create(parent:Uri,name:String,type:String):Uri {
        val uri=requireNotNull(D.createDocument(resolver,parent,type,name))
        if(children(parent).none { it.name==name && it.uri==uri }) {
            D.deleteDocument(resolver,uri)
            error("nameCollision")
        }
        return uri
    }
    private fun parts(path:String):List<String> = path.split('/').onEach {
        require(it.isNotEmpty() && it!="." && it!=".." && !it.contains('\\') && !it.contains('\u0000'))
    }
    private fun descend(names:List<String>,allowCreate:Boolean):Uri {
        var dir=root
        for(name in names) {
            val existing=children(dir).singleOrNull { it.name==name }
            dir=if(existing!=null) { check(existing.dir);existing.uri }
                else { check(allowCreate);create(dir,name,directory) }
        }
        return dir
    }
    private fun bytes(uri:Uri):ByteArray = requireNotNull(resolver.openInputStream(uri)).use { input ->
        val output=java.io.ByteArrayOutputStream()
        val buf=ByteArray(65536)
        while(true){ val n=input.read(buf);if(n<0) break
            check(output.size()+n<=64*1024*1024);output.write(buf,0,n) }
        output.toByteArray()
    }
    private fun hash(uri:Uri)=MessageDigest.getInstance("SHA-256").digest(bytes(uri)).joinToString("") { "%02x".format(it) }
    private fun recover() {
        val json=log.getString(tree.toString(),null) ?:return
        val tx=JSONObject(json)
        val parent=Uri.parse(tx.getString("parent"))
        val rows=children(parent)
        val old=rows.singleOrNull { it.name==tx.getString("backup") }
        val target=rows.singleOrNull { it.name==tx.getString("name") }
        if(old!=null) {
            if(target==null) requireNotNull(D.renameDocument(resolver,old.uri,tx.getString("name")))
            else if(hash(target.uri)==tx.getString("hash")) check(D.deleteDocument(resolver,old.uri))
            else error("recoveryNeedsReview")
        }
        rows.singleOrNull { it.name==tx.getString("temp") }?.let {check(D.deleteDocument(resolver,it.uri))}
        check(log.edit().remove(tree.toString()).commit())
    }
    fun run(op:String,path:String,data:String?,expected:String?):Any? {
        recover()
        if(op=="list") {
            val out=JSONArray()
            fun visit(dir:Uri,prefix:String) {
                for(e in children(dir)) {
                    val p=prefix+e.name
                    out.put(JSONObject().put("path",p).put("dir",e.dir).put("size",e.size).put("time",e.time))
                    if(e.dir)visit(e.uri,"$p/")
                }
            }
            visit(root,"")
            return out
        }
        val names=parts(path)
        if(op=="mkdir"){descend(names,true);return null}
        val name=names.last()
        val parent=descend(names.dropLast(1),op=="write")
        val old=children(parent).singleOrNull { it.name==name }
        if(op=="read")return Base64.encodeToString(bytes(requireNotNull(old).uri),Base64.NO_WRAP)
        if(op=="rmdir"){
            val entry=requireNotNull(old)
            check(entry.dir && children(entry.uri).isEmpty())
            check(D.deleteDocument(resolver,entry.uri))
            return null
        }
        check(old?.let {hash(it.uri)}==expected)
        if(op=="remove"){check(D.deleteDocument(resolver,requireNotNull(old).uri));return null}
        require(op=="write")
        val raw=Base64.decode(requireNotNull(data),Base64.DEFAULT)
        check(raw.size<=64*1024*1024)
        val suffix=UUID.randomUUID().toString()
        val temp=".tessera-$suffix.tmp"
        val backup=".tessera-$suffix.bak"
        val digest=MessageDigest.getInstance("SHA-256").digest(raw).joinToString("") { "%02x".format(it) }
        val tx=JSONObject().put("parent",parent.toString()).put("name",name).put("temp",temp).put("backup",backup).put("hash",digest)
        check(log.edit().putString(tree.toString(),tx.toString()).commit())
        try {
            val staged=create(parent,temp,"application/octet-stream")
            requireNotNull(resolver.openFileDescriptor(staged,"w")).let { fd ->
                android.os.ParcelFileDescriptor.AutoCloseOutputStream(fd).use { it.write(raw);it.flush();it.fd.sync() }
            }
            check(hash(staged)==digest)
            val current=children(parent).singleOrNull { it.name==name }
            check(current?.let {hash(it.uri)}==expected)
            if(current!=null)requireNotNull(D.renameDocument(resolver,current.uri,backup))
            requireNotNull(D.renameDocument(resolver,staged,name))
            check(children(parent).any { it.name==name && hash(it.uri)==digest })
        } finally { recover() }
        return null
    }
}
