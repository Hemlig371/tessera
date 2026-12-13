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
    private val legacyTemporaryName = Regex("\\.tessera-[0-9a-f-]{36}\\.(tmp|bak)",RegexOption.IGNORE_CASE)
    private fun internalName(name:String)=name.equals(".tessera-trash",ignoreCase=true) || name.startsWith(".tessera-recovery-",ignoreCase=true) ||
        name.startsWith(".tessera-stage-",ignoreCase=true) || legacyTemporaryName.matches(name)
    private fun containsUserEntries(uri:Uri)=children(uri).any { !internalName(it.name) }
    private data class Entry(val uri:Uri,val name:String,val dir:Boolean,val size:Long,val time:Long)
    private fun children(parent:Uri,vararg wanted:String):List<Entry> {
        val rows=mutableListOf<Entry>()
        val listing=D.buildChildDocumentsUriUsingTree(tree,D.getDocumentId(parent))
        val columns=arrayOf(D.Document.COLUMN_DOCUMENT_ID,D.Document.COLUMN_DISPLAY_NAME,D.Document.COLUMN_MIME_TYPE,D.Document.COLUMN_SIZE,D.Document.COLUMN_LAST_MODIFIED)
        val selection=if(wanted.isEmpty())null else D.Document.COLUMN_DISPLAY_NAME+
            " IN ("+wanted.joinToString(",") { "?" }+")"
        requireNotNull(resolver.query(listing,columns,selection,if(selection==null)null else wanted,null)).use { c ->
            while(c.moveToNext()){
                val name=c.getString(1)
                // SAF providers may ignore selection. Retain only exact matches.
                if(wanted.isNotEmpty() && name !in wanted)continue
                rows.add(Entry(D.buildDocumentUriUsingTree(tree,c.getString(0)),name,c.getString(2)==directory,c.getLong(3),c.getLong(4)))
            }
            check(c.extras.getString(D.EXTRA_ERROR)==null && !c.extras.getBoolean(D.EXTRA_LOADING))
        }
        return rows
    }
    private fun create(parent:Uri,name:String,type:String):Uri {
        val uri=requireNotNull(D.createDocument(resolver,parent,type,name))
        if(children(parent,name).none { it.name==name && it.uri==uri }) {
            if(type!=directory)D.deleteDocument(resolver,uri)
            error("nameCollision")
        }
        return uri
    }
    private fun parts(path:String):List<String> = path.split('/').onEach {
        require(it.isNotEmpty() && it!="." && it!=".." && !it.contains('\\') && !it.contains('\u0000') && !internalName(it))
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
    private fun hash(uri:Uri)=checkNotNull(streamHash(uri,64L*1024*1024,ByteArray(65536)))
    private fun streamHash(uri:Uri,limit:Long,buffer:ByteArray):String? {
        val digest=MessageDigest.getInstance("SHA-256")
        var size=0L
        requireNotNull(resolver.openInputStream(uri)).use { input ->
            while(true){
                val count=input.read(buffer)
                if(count<0)break
                size+=count
                check(size<=64L*1024*1024)
                digest.update(buffer,0,count)
            }
        }
        return if(size>limit)null else digest.digest().joinToString("") { "%02x".format(it) }
    }
    private fun rename(parent:Uri,source:Uri,name:String):Uri {
        val renamed=requireNotNull(D.renameDocument(resolver,source,name))
        check(children(parent,name).any { it.name==name && it.uri==renamed })
        return renamed
    }
    private fun archiveToTrash(parent:Uri,saved:Uri,name:String) {
        // Only completed transactions reach this helper. A provider failure leaves the backup intact.
        runCatching {
            val existing=children(root).singleOrNull { it.name.equals(".tessera-trash",true) }
            val trash=if(existing!=null){check(existing.dir);existing.uri}
                else create(root,".tessera-trash",directory)
            val moved=requireNotNull(D.moveDocument(resolver,saved,parent,trash))
            val dot=name.lastIndexOf('.')
            val ext=if(dot>0 && name.length-dot<=17)name.substring(dot) else ""
            val stem=if(ext.isNotEmpty())name.substring(0,dot) else name
            val short=stem.take(32).trimEnd()
            val finalName="${short}_${System.currentTimeMillis()}_${UUID.randomUUID()}$ext"
            rename(trash,moved,finalName)
        }
    }
    private fun clearTransaction() {
        check(log.edit().remove(tree.toString()).commit())
    }
    private fun recover(verified:Uri?=null,prior:Entry?=null) {
        val json=log.getString(tree.toString(),null) ?:return
        val tx=JSONObject(json)
        val parent=Uri.parse(tx.getString("parent"))
        val rows=children(parent,tx.getString("backup"),tx.getString("name"),tx.optString("temp"))
        val old=rows.singleOrNull { it.name==tx.getString("backup") }
        val target=rows.singleOrNull { it.name==tx.getString("name") }
        if(old!=null && target==null)rename(parent,old.uri,tx.getString("name"))
        // A concurrent editor can still write through an open handle to the old file.
        // Leave that file intact if something already occupies the destination.
        rows.singleOrNull { !it.dir && it.name==tx.optString("temp") }?.let {check(D.deleteDocument(resolver,it.uri))}
        clearTransaction()
        if(old!=null && target!=null){
            val unchanged=tx.has("preimage") && runCatching {
                val stable=verified!=null && prior!=null && prior.time>0 &&
                    old.size==prior.size && old.time==prior.time
                (target.uri==verified || hash(target.uri)==tx.getString("hash")) &&
                    (stable || hash(old.uri)==tx.getString("preimage"))
            }.getOrDefault(false)
            if(!unchanged || !runCatching { D.deleteDocument(resolver,old.uri) }.getOrDefault(false))
                archiveToTrash(parent,old.uri,tx.getString("name"))
        }
    }
    private fun scanHashes(data:String):JSONArray {
        val request=JSONObject(data)
        val paths=request.getJSONArray("paths")
        val limit=request.getLong("limit")
        require(paths.length()<=32 && limit in 0L..64L*1024*1024)
        val listings=mutableMapOf<Uri,Map<String,List<Entry>>>()
        val hashes=JSONArray()
        val buffer=ByteArray(65536)
        repeat(paths.length()) { index ->
            val names=parts(paths.getString(index))
            var parent=root
            for((depth,name) in names.withIndex()){
                val entries=listings.getOrPut(parent) { children(parent).groupBy { it.name } }
                val entry=requireNotNull(entries[name]?.singleOrNull())
                check(entry.dir==(depth<names.lastIndex))
                parent=entry.uri
            }
            hashes.put(streamHash(parent,limit,buffer) ?: JSONObject.NULL)
        }
        return hashes
    }
    fun run(op:String,path:String,data:String?,expected:String?):Any? {
        recover()
        if(op=="hashes")return scanHashes(requireNotNull(data))
        if(op=="list") {
            val out=JSONArray()
            val patterns=JSONArray(data ?: "[]")
            val excluded=List(patterns.length()) { Regex(patterns.getString(it)) }
            fun visit(dir:Uri,prefix:String) {
                for(e in children(dir)) {
                    if(internalName(e.name))continue
                    val p=prefix+e.name
                    if(excluded.any { it.containsMatchIn(p) })continue
                    out.put(JSONObject().put("path",p).put("dir",e.dir).put("size",e.size).put("time",e.time))
                    if(path.isEmpty() && e.dir)visit(e.uri,"$p/")
                }
            }
            if(path.isEmpty())visit(root,"") else visit(descend(parts(path),false),"$path/")
            return out
        }
        val names=if(path.startsWith(".tessera-trash/")){
            val name=parts(path.substringAfter('/')).single()
            require(name.contains(" (conflict ") && expected==null && op in listOf("kind","read","write","conflictHash"))
            listOf(".tessera-trash",name)
        }else parts(path)
        if(op=="kind"){
            var dir=root
            for((index,name) in names.withIndex()){
                val entry=children(dir,name).singleOrNull { it.name==name } ?:return null
                if(index==names.lastIndex)return if(entry.dir)"dir" else "file"
                if(!entry.dir)return null
                dir=entry.uri
            }
            return null
        }
        if(op=="mkdir"){descend(names,true);return null}
        val name=names.last()
        val parent=descend(names.dropLast(1),op=="write")
        val old=children(parent,name).singleOrNull { it.name==name }
        if(op=="conflictHash" && names.first()==".tessera-trash")return hash(requireNotNull(old).uri)
        if(op=="read")return Base64.encodeToString(bytes(requireNotNull(old).uri),Base64.NO_WRAP)
        val suffix=UUID.randomUUID().toString()
        val backup=".tessera-recovery-$suffix-${name.take(32)}"
        if(op=="removeCopied" || op=="remove" || op=="rmdir"){
            val entry=requireNotNull(old)
            if(op=="rmdir")check(entry.dir && !containsUserEntries(entry.uri))
            else check(!entry.dir && hash(entry.uri)==expected)
            val tx=JSONObject().put("parent",parent.toString()).put("name",name).put("backup",backup)
            check(log.edit().putString(tree.toString(),tx.toString()).commit())
            try {
                val saved=rename(parent,entry.uri,backup)
                if(entry.dir)check(!containsUserEntries(saved))else check(hash(saved)==expected)
                clearTransaction()
                if(op!="removeCopied" || !runCatching {
                    D.deleteDocument(resolver,saved)
                }.getOrDefault(false))archiveToTrash(parent,saved,name)
            } finally { recover() }
            return null
        }
        check((old==null)==(expected==null) && old?.dir!=true)
        require(op=="write")
        val raw=Base64.decode(requireNotNull(data),Base64.DEFAULT)
        check(raw.size<=64*1024*1024)
        val temp=".tessera-stage-$suffix.tmp"
        val digest=MessageDigest.getInstance("SHA-256").digest(raw).joinToString("") { "%02x".format(it) }
        val tx=JSONObject().put("parent",parent.toString()).put("name",name).put("temp",temp).put("backup",backup).put("hash",digest).put("preimage",expected)
        check(log.edit().putString(tree.toString(),tx.toString()).commit())
        var verified:Uri?=null
        try {
            val staged=create(parent,temp,"application/octet-stream")
            requireNotNull(resolver.openFileDescriptor(staged,"w")).let { fd ->
                android.os.ParcelFileDescriptor.AutoCloseOutputStream(fd).use { it.write(raw);it.flush();it.fd.sync() }
            }
            check(hash(staged)==digest)
            val current=children(parent,name).singleOrNull { it.name==name }
            check(current?.uri==old?.uri && current?.let {hash(it.uri)}==expected)
            if(current!=null){
                val saved=rename(parent,current.uri,backup)
                check(hash(saved)==expected)
            }
            val installed=rename(parent,staged,name)
            check(hash(installed)==digest)
            verified=installed
        } finally { recover(verified,old) }
        return null
    }
}
