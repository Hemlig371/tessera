package app.tessera.personal

import android.util.Base64
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import kotlin.concurrent.thread

private const val MAX_OUTBOUND_MAIL=20*1024*1024
private const val MAX_INBOUND_MAIL=22*1024*1024

@CapacitorPlugin(name = "SyncMail")
class SyncMailPlugin : Plugin() {
    private data class Account(val host:String,val port:Int,val user:String,val password:String)
    private fun account(call:PluginCall,prefix:String):Account {
        val host=call.getString(prefix+"Host") ?: throw IllegalArgumentException()
        val port=call.getInt(prefix+"Port") ?: throw IllegalArgumentException()
        val user=call.getString("user") ?: throw IllegalArgumentException()
        val password=call.getString("password") ?: throw IllegalArgumentException()
        if (!host.matches(Regex("[A-Za-z0-9.-]{1,253}")) || port !in 1..65535 ||
            user.length !in 1..254 || user.any { it=='\r' || it=='\n' } ||
            password.length !in 1..1024 || password.any { it=='\r' || it=='\n' })
            throw IllegalArgumentException()
        return Account(host,port,user,password)
    }
    private class Channel(private val socket:java.net.Socket) : AutoCloseable {
        val input=BufferedInputStream(socket.inputStream)
        private val out=BufferedOutputStream(socket.outputStream)
        fun send(value:String,flush:Boolean=true) {
            out.write(value.toByteArray(Charsets.UTF_8))
            if(flush)out.flush()
        }
        fun line(max:Int=16384):String {
            val out=ByteArrayOutputStream()
            while(true) {
                val b=input.read()
                if(b<0) throw java.io.EOFException("transportClosed")
                if(b==10) break
                if(out.size()>=max) throw IllegalStateException("mailLimit")
                if(b!=13) out.write(b)
            }
            return out.toString("UTF-8")
        }
        fun literal(size:Int):ByteArray {
            if(size<0 || size>MAX_INBOUND_MAIL) throw IllegalStateException("mailLimit")
            val bytes=ByteArray(size)
            var offset=0
            while(offset<size) {
                val n=input.read(bytes,offset,size-offset)
                if(n<0) throw java.io.EOFException("transportClosed")
                offset+=n
            }
            return bytes
        }
        override fun close()=socket.close()
    }
    private class Smtp(val channel:Channel,val hello:String,val startTls:Boolean) : AutoCloseable {
        var authenticated=false
        val opened=System.nanoTime()
        var lastUsed=opened
        override fun close()=channel.close()
    }
    private class Imap(val channel:Channel,val validity:Long,val next:Long) : AutoCloseable {
        val opened=System.nanoTime()
        var window:HeaderWindow?=null
        override fun close()=channel.close()
    }
    private data class Candidate(val uid:Long,val size:Int)
    private data class HeaderWindow(val cursor:Long,val end:Long,val candidates:List<Candidate>)
    private data class Session<T:AutoCloseable>(val id:String,val owner:Account,val transport:T)
    private val smtpLock=Any()
    private val imapLock=Any()
    private var smtpSession:Session<Smtp>?=null
    private var imapSession:Session<Imap>?=null
    private fun sessionId(call:PluginCall)=call.getString("sessionId")
        ?.takeIf { it.matches(Regex("[0-9a-f-]{36}")) }
    private fun closeSessions(id:String?) {
        val smtp=runCatching {
            synchronized(smtpLock){
                val saved=smtpSession
                if(id==null || saved?.id==id){
                    smtpSession=null
                    saved?.transport?.close()
                }
            }
        }
        val imap=runCatching {
            synchronized(imapLock){
                val saved=imapSession
                if(id==null || saved?.id==id){
                    imapSession=null
                    saved?.transport?.close()
                }
            }
        }
        smtp.getOrThrow()
        imap.getOrThrow()
    }

    @PluginMethod fun close(call:PluginCall) {
        launch(call) {
            sessionId(call)?.let { closeSessions(it) }
            JSObject()
        }
    }

    override fun handleOnDestroy(){
        thread(name="tessera-close-mail"){
            runCatching { closeSessions(null) }
        }
        super.handleOnDestroy()
    }

    private fun tcp(account:Account):java.net.Socket {
        val socket=java.net.Socket()
        try {
            socket.connect(InetSocketAddress(account.host,account.port),12000)
            socket.soTimeout=18000
            return socket
        } catch(e:Exception){socket.close();throw e}
    }
    private fun secure(account:Account,plain:java.net.Socket):Channel {
        try {
            val factory=SSLSocketFactory.getDefault() as SSLSocketFactory
            val ssl=factory.createSocket(plain,account.host,account.port,true) as SSLSocket
            ssl.soTimeout=18000
            val params=ssl.sslParameters
            params.endpointIdentificationAlgorithm="HTTPS"
            ssl.sslParameters=params
            ssl.startHandshake()
            return Channel(ssl)
        } catch(e:Exception){plain.close();throw e}
    }
    private fun connect(account:Account)=secure(account,tcp(account))

    private fun smtpConnect(account:Account,startTls:Boolean):Pair<Channel,String> {
        val plain=tcp(account)
        try {
            if(startTls){
                val channel=Channel(plain)
                smtpResponse(channel,220)
                channel.send("EHLO tessera.local\r\n")
                smtpResponse(channel,250)
                channel.send("STARTTLS\r\n")
                smtpResponse(channel,220)
            }
            val channel=secure(account,plain)
            if(!startTls)smtpResponse(channel,220)
            channel.send("EHLO tessera.local\r\n")
            return channel to smtpResponse(channel,250)
        } catch(e:Exception){plain.close();throw e}
    }
    private val smtpSizeExtension=Regex("(?im)^250[- ]SIZE(?:[ \t]+(\\d+))?[ \t]*$")
    private fun smtpStartTls(call:PluginCall):Boolean=when(call.getString("smtpSecurity")){
        null,"tls"->false
        "starttls"->true
        else->throw IllegalArgumentException()
    }
    @PluginMethod fun smtpSize(call:PluginCall) {
        launch(call) {
            val owner=account(call,"smtp")
            val id=sessionId(call)
            val startTls=smtpStartTls(call)
            val (channel,hello)=smtpConnect(owner,startTls)
            val bytes=smtpSizeExtension.find(hello)?.groupValues?.get(1)?.toLongOrNull()?.takeIf { it>0 }
            synchronized(smtpLock){
                if(id!=null){
                    val previous=smtpSession
                    smtpSession=null
                    try { previous?.transport?.close() }
                    catch(error:Exception){runCatching { channel.close() };throw error}
                    smtpSession=Session(id,owner,Smtp(channel,hello,startTls))
                }else channel.use { runCatching { it.send("QUIT\r\n") } }
            }
            JSObject().apply { if(bytes!=null)put("bytes",bytes) }
        }
    }
    private fun smtpResponse(channel:Channel,code:Int):String {
        val first=channel.line()
        val actual=first.take(3).toIntOrNull() ?:throw IllegalStateException("mailRejected")
        val text=StringBuilder(first)
        var current=first
        var count=0
        while(current.length>3 && current[3]=='-') {
            if(++count>64) throw IllegalStateException("mailLimit")
            current=channel.line()
            if(current.take(3).toIntOrNull()!=actual) throw IllegalStateException("mailRejected")
            text.append('\n').append(current)
        }
        if(actual!=code){
            val status=text.lineSequence().map { it.drop(4).trimStart().substringBefore(' ') }.toSet()
            val failure=when{
                "4.2.2" in status || "5.2.2" in status -> "mailboxFull"
                "5.3.4" in status -> "mailSizeRejected"
                actual==421 -> "mailConnectionFailed"
                actual==452 || actual==552 -> "mailStorageOrSizeRejected"
                actual in setOf(530,534,535) -> "smtpAuthenticationFailed"
                else -> "mailTransportFailed"
            }
            throw IllegalStateException(failure)
        }
        return text.toString()
    }
    private fun imapQuote(value:String):String {
        if(value.any { it.code<32 || it.code==127 }) throw IllegalArgumentException()
        return "\"" + value.replace("\\","\\\\").replace("\"","\\\"") + "\""
    }
    private fun imap(channel:Channel,tag:String,cmd:String,consumer:(String,Channel)->Unit={_,_->}) {
        channel.send("$tag $cmd\r\n")
        repeat(4096) {
            val line=channel.line()
            if(line.startsWith("$tag ")) {
                if(!line.startsWith("$tag OK",ignoreCase=true)) throw IllegalStateException("mailRejected")
                return
            }
            consumer(line,channel)
        }
        throw IllegalStateException("mailLimit")
    }
    private fun header(head:String,name:String):String? =
        head.lineSequence().firstOrNull { it.substringBefore(':').equals(name,true) }
            ?.substringAfter(':')?.trim()

    private fun fetchLiterals(channel:Channel,tag:String,range:String,section:String,consume:(Long,ByteArray,Int?)->Unit) {
        val fetchLine=Regex("^\\* \\d+ FETCH \\(",RegexOption.IGNORE_CASE)
        val uidField=Regex("\\bUID[ \\t]+(\\d+)\\b",RegexOption.IGNORE_CASE)
        val bodyField=Regex("BODY\\["+Regex.escape(section)+"\\](?:[ \\t]+)",RegexOption.IGNORE_CASE)
        val literal=Regex("\\{(\\d+)\\}$")
        val messageSize=Regex("""\bRFC822[.]SIZE[ \t]+(\d+)\b""",RegexOption.IGNORE_CASE)
        val sizes=if(section=="HEADER")" RFC822.SIZE" else ""
        var remaining=2*MAX_INBOUND_MAIL
        imap(channel,tag,"UID FETCH $range (UID$sizes BODY.PEEK[$section])") { line,ch ->
            if(fetchLine.containsMatchIn(line) && bodyField.containsMatchIn(line)) {
                val size=literal.find(line)?.groupValues?.get(1)?.toIntOrNull()
                    ?: throw IllegalStateException("imapFetchFailed")
                if(size>remaining)throw IllegalStateException("imapFetchFailed")
                remaining-=size
                val raw=ch.literal(size)
                val tail=ch.line()
                if(!tail.trimEnd().endsWith(")"))throw IllegalStateException("imapFetchFailed")
                val uid=uidField.find(line)?.groupValues?.get(1)?.toLongOrNull()
                    ?: uidField.find(tail)?.groupValues?.get(1)?.toLongOrNull()
                    ?: throw IllegalStateException("imapFetchFailed")
                val advertised=messageSize.find(line)?.groupValues?.get(1)?.toIntOrNull()
                    ?: messageSize.find(tail)?.groupValues?.get(1)?.toIntOrNull()
                consume(uid,raw,advertised)
            }
        }
    }
    private fun launch(call:PluginCall,block:()->JSObject) {
        thread(name="tessera-sync-mail") {
            try { call.resolve(block()) }
            catch (error:Exception) {
                val known=setOf("mailConnectionFailed","mailboxFull","mailSizeRejected","mailStorageOrSizeRejected","smtpAuthenticationFailed","imapFetchFailed")
                val failure=when(error){
                    is java.net.SocketTimeoutException -> "mailTimeout"
                    is javax.net.ssl.SSLException -> "mailTlsFailed"
                    is java.io.EOFException,is java.net.SocketException,is java.net.UnknownHostException -> "mailConnectionFailed"
                    else -> error.message?.takeIf { it in known } ?: "mailTransportFailed"
                }
                call.reject(failure)
            }
        }
    }
    @PluginMethod fun send(call:PluginCall) {
        launch(call) {
            val a=account(call,"smtp")
            val address=call.getString("address") ?: throw IllegalArgumentException()
            if(!address.matches(Regex("[A-Za-z0-9.!#\$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]{1,253}"))) throw IllegalArgumentException()
            val payload=call.getString("payload") ?: throw IllegalArgumentException()
            if(payload.length>MAX_OUTBOUND_MAIL || !payload.matches(Regex("[A-Za-z0-9+/=]+"))) throw IllegalArgumentException()
            val kind=call.getString("kind") ?: throw IllegalArgumentException()
            val source=call.getString("source") ?: throw IllegalArgumentException()
            val id=call.getString("id") ?: throw IllegalArgumentException()
            val offset=call.getInt("offset") ?: -1
            if(kind !in setOf("packet","receipt","chunk") ||
                !source.matches(Regex("[0-9a-f-]{36}")) || !id.matches(Regex("[0-9a-f-]{36}")) ||
                offset < -1) throw IllegalArgumentException()
            val headers="From: <$address>\r\nTo: <$address>\r\nSubject: Sync data\r\n"+
                "MIME-Version: 1.0\r\nContent-Type: application/octet-stream\r\n"+
                "Content-Transfer-Encoding: base64\r\nX-Tessera-Wire: 2\r\n"+
                "X-Tessera-Kind: $kind\r\nX-Tessera-Source: $source\r\n"+
                "X-Tessera-Id: $id\r\nX-Tessera-Offset: $offset\r\n\r\n"
            val mimeSize=headers.length+payload.length+2*((payload.length+75)/76)
            if(mimeSize>MAX_OUTBOUND_MAIL)throw IllegalStateException("mailSizeRejected")
            synchronized(smtpLock){
                val id=sessionId(call)
                val saved=smtpSession
                smtpSession=null
                val startTls=smtpStartTls(call)
                val reused=id!=null && saved?.id==id && saved.owner==a && saved.transport.startTls==startTls &&
                    System.nanoTime()-saved.transport.lastUsed<30_000_000_000L &&
                    System.nanoTime()-saved.transport.opened<90_000_000_000L
                var session=if(reused)requireNotNull(saved).transport
                else{
                    saved?.transport?.close()
                    val (channel,hello)=smtpConnect(a,startTls)
                    Smtp(channel,hello,startTls)
                }
                try{
                    try{prepareSmtp(session,a,address,mimeSize)}catch(error:Exception){
                        val stale=error is java.net.SocketException || error is java.io.EOFException ||
                            error is java.net.SocketTimeoutException || error.message=="mailConnectionFailed"
                        if(!reused||!stale)throw error
                        session.close()
                        val (channel,hello)=smtpConnect(a,startTls)
                        session=Smtp(channel,hello,startTls)
                        prepareSmtp(session,a,address,mimeSize)
                    }
                    val ch=session.channel
                    ch.send(headers,flush=false)
                    for(i in payload.indices step 76) ch.send(payload.substring(i,minOf(payload.length,i+76))+"\r\n",flush=false)
                    ch.send(".\r\n");smtpResponse(ch,250)
                    session.lastUsed=System.nanoTime()

                    if(id!=null)smtpSession=Session(id,a,session)
                    else{
                        runCatching { ch.send("QUIT\r\n") }
                        session.close()
                    }
                }catch(error:Exception){session.close();throw error}
            }
            JSObject()
        }
    }
    private fun prepareSmtp(session:Smtp,a:Account,address:String,mimeSize:Int){
        val ch=session.channel
        val hello=session.hello
        val size=smtpSizeExtension.find(hello)
        val maximum=size?.groupValues?.get(1)?.toLongOrNull()
        if(maximum!=null && maximum>0 && mimeSize.toLong()>maximum)throw IllegalStateException("mailSizeRejected")
        if(!session.authenticated){
            val authentication=hello.lineSequence().map { it.drop(4) }
              .firstOrNull { it.startsWith("AUTH ",true)||it.startsWith("AUTH=",true) }
              ?.drop(5)?.uppercase()?.split(' ').orEmpty()
            if("PLAIN" !in authentication && "LOGIN" in authentication){
                ch.send("AUTH LOGIN\r\n");smtpResponse(ch,334)
                ch.send(Base64.encodeToString(a.user.toByteArray(Charsets.UTF_8),Base64.NO_WRAP)+"\r\n");smtpResponse(ch,334)
                ch.send(Base64.encodeToString(a.password.toByteArray(Charsets.UTF_8),Base64.NO_WRAP)+"\r\n");smtpResponse(ch,235)
            }else{
                ch.send("AUTH PLAIN "+Base64.encodeToString(
                    ("\u0000"+a.user+"\u0000"+a.password).toByteArray(Charsets.UTF_8),Base64.NO_WRAP)+"\r\n")
                smtpResponse(ch,235)
            }
            session.authenticated=true
        }
        val declaredSize=if(size!=null)" SIZE=$mimeSize" else ""
        ch.send("MAIL FROM:<$address>$declaredSize\r\n");smtpResponse(ch,250)
        ch.send("RCPT TO:<$address>\r\n");smtpResponse(ch,250)
        ch.send("DATA\r\n");smtpResponse(ch,354)
    }
    private fun fetchMessage(uid:Long,head:String,body:String):JSObject? {
        if(header(head,"X-Tessera-Wire")!="2")return null
        val kind=header(head,"X-Tessera-Kind")
        val source=header(head,"X-Tessera-Source")
        val id=header(head,"X-Tessera-Id")
        val offset=header(head,"X-Tessera-Offset")?.toIntOrNull()
        val data=body.replace(Regex("\\s"),"")
        if(kind !in setOf("packet","receipt","chunk") || source==null || id==null ||
            offset==null || data.length>MAX_OUTBOUND_MAIL || !data.matches(Regex("[A-Za-z0-9+/=]+")))return null
        return JSObject().put("uid",uid).put("kind",kind).put("source",source)
            .put("id",id).put("offset",offset).put("payload",data)
    }

    @PluginMethod fun fetch(call:PluginCall) {
        launch(call) {
            val a=account(call,"imap")
            val after=call.data.optLong("afterUid",0)
            val limit=call.getInt("limit") ?: 16
            if(after !in 0L..4_294_967_295L || limit !in 1..16) throw IllegalArgumentException()
            synchronized(imapLock){
                val id=sessionId(call)
                val saved=imapSession
                imapSession=null
                val matching=saved?.takeIf { id!=null && it.id==id && it.owner==a }?.transport
                val reused=matching!=null && System.nanoTime()-matching.opened<60_000_000_000L
                var session=if(reused)requireNotNull(matching) else{
                    saved?.transport?.close()
                    reopenImap(a,matching)
                }
                try{
                    val page=try{imapPage(session,after,limit)}catch(error:Exception){
                        if(!reused&&limit==1)throw error
                        val retryLimit=if(session.window!=null)1 else limit
                        session.close()
                        session=reopenImap(a,session)
                        imapPage(session,after,retryLimit)
                    }
                    if(id!=null)imapSession=Session(id,a,session)
                    else session.close()
                    page
                }catch(error:Exception){session.close();throw error}
            }
        }
    }

    private fun reopenImap(a:Account,previous:Imap?):Imap{
        val next=openImap(a)
        if(previous?.validity==next.validity)next.window=previous.window
        return next
    }

    private fun openImap(a:Account):Imap{
        var validity=0L
        var uidNext=0L
        val ch=connect(a)
        try{
            if(!ch.line().startsWith("* OK",ignoreCase=true)) throw IllegalStateException()
            // LOGIN fallback uses the authenticated TLS connection.
            ch.send("a01 AUTHENTICATE PLAIN\r\n")
            val challenge=ch.line()
            if(challenge.startsWith("+")) {
                ch.send(Base64.encodeToString(("\u0000"+a.user+"\u0000"+a.password).toByteArray(Charsets.UTF_8),Base64.NO_WRAP)+"\r\n")
                var ok=false
                for(i in 0 until 64) {
                    val response=ch.line()
                    if(response.startsWith("a01 ")) {
                        ok=response.startsWith("a01 OK",true)
                        break
                    }
                }
                if(!ok) throw IllegalStateException("mailRejected")
            } else if(challenge.startsWith("a01 NO",true) &&
                challenge.contains("Unsupported authentication mechanism",true)) {
                imap(ch,"a01b","LOGIN "+imapQuote(a.user)+" "+imapQuote(a.password))
            } else throw IllegalStateException("mailRejected")
            imap(ch,"a02","SELECT INBOX") { line,_ ->
                val match=Regex("UIDVALIDITY (\\d+)",RegexOption.IGNORE_CASE).find(line)
                if(match!=null) validity=match.groupValues[1].toLong()
                val next=Regex("UIDNEXT (\\d+)",RegexOption.IGNORE_CASE).find(line)
                if(next!=null) uidNext=next.groupValues[1].toLong()
            }
            if(validity<=0 || uidNext<=0) throw IllegalStateException("mailRejected")
            return Imap(ch,validity,uidNext)
        }catch(error:Exception){ch.close();throw error}
    }

    private fun imapPage(session:Imap,after:Long,limit:Int):JSObject{
        val ch=session.channel
        val messages=JSArray()
        val invalidMessages=JSArray()
        var lastFetchedUid=after
        val found=sortedMapOf<Long,Candidate>()
        val start=after+1
        val saved=session.window
        session.window=null
        val end=if(saved?.cursor==after)saved.end else minOf(session.next-1,start+511)
        if(saved?.cursor==after)saved.candidates.forEach { found[it.uid]=it }
        else if(start<=end)fetchLiterals(ch,"a03","$start:$end","HEADER") { uid,raw,size ->
            if(uid in start..end && header(raw.toString(Charsets.UTF_8),"X-Tessera-Wire")=="2")
                found[uid]=Candidate(uid,size?.takeIf { it>0 } ?: MAX_INBOUND_MAIL)
        }
        session.window=HeaderWindow(after,end,found.values.toList())
        var budget=MAX_INBOUND_MAIL
        val selected=found.values.take(limit).takeWhile {
            budget-=minOf(it.size,MAX_INBOUND_MAIL)
            budget>=0
        }.map { it.uid }
        if(selected.isNotEmpty()){
            val bodies=mutableMapOf<Long,ByteArray>()
            fetchLiterals(ch,"a04",selected.joinToString(","),"") { uid,raw,_ ->
                if(uid in selected)bodies[uid]=raw
            }
            var bytes=0
            for(uid in selected){
                val raw=bodies[uid]
                if(raw!=null){
                    if(bytes+raw.size>MAX_INBOUND_MAIL)break
                    bytes+=raw.size
                    val mime=raw.toString(Charsets.UTF_8)
                    val separator=Regex("\r?\n\r?\n").find(mime)
                    val head=separator?.let { mime.substring(0,it.range.first) } ?: mime
                    val item=separator?.let { fetchMessage(uid,head,mime.substring(it.range.last+1)) }
                    if(item!=null)messages.put(item)
                    else invalidMessages.put(JSObject().put("uid",uid).put("source",header(head,"X-Tessera-Source")))
                }
                lastFetchedUid=uid
            }
        }
        val remaining=found.values.filter { it.uid>lastFetchedUid }
        if(remaining.isEmpty()){
            lastFetchedUid=maxOf(lastFetchedUid,end)
            session.window=null
        }else session.window=HeaderWindow(lastFetchedUid,end,remaining)
        return JSObject().apply {
            put("uidValidity",session.validity.toString())
            put("lastFetchedUid",lastFetchedUid.toString())
            put("messages",messages)
            put("invalidMessages",invalidMessages)
        }
    }
}
