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
                if(b<0) throw IllegalStateException("transportClosed")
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
                if(n<0) throw IllegalStateException("transportClosed")
                offset+=n
            }
            return bytes
        }
        override fun close()=socket.close()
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
            val (channel,hello)=smtpConnect(account(call,"smtp"),smtpStartTls(call))
            channel.use {
                val bytes=smtpSizeExtension.find(hello)?.groupValues?.get(1)?.toLongOrNull()?.takeIf { it>0 }
                runCatching { it.send("QUIT\r\n") }
                JSObject().apply { if(bytes!=null)put("bytes",bytes) }
            }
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

    private fun fetchLiterals(channel:Channel,tag:String,range:String,section:String,consume:(Long,ByteArray)->Unit) {
        val fetchLine=Regex("^\\* \\d+ FETCH \\(",RegexOption.IGNORE_CASE)
        val uidField=Regex("\\bUID[ \\t]+(\\d+)\\b",RegexOption.IGNORE_CASE)
        val bodyField=Regex("BODY\\["+Regex.escape(section)+"\\](?:[ \\t]+)",RegexOption.IGNORE_CASE)
        val literal=Regex("\\{(\\d+)\\}$")
        imap(channel,tag,"UID FETCH $range (UID BODY.PEEK[$section])") { line,ch ->
            if(fetchLine.containsMatchIn(line) && bodyField.containsMatchIn(line)) {
                val size=literal.find(line)?.groupValues?.get(1)?.toIntOrNull()
                    ?: throw IllegalStateException("imapFetchFailed")
                val raw=ch.literal(size)
                val tail=ch.line()
                if(!tail.trimEnd().endsWith(")"))throw IllegalStateException("imapFetchFailed")
                val uid=uidField.find(line)?.groupValues?.get(1)?.toLongOrNull()
                    ?: uidField.find(tail)?.groupValues?.get(1)?.toLongOrNull()
                    ?: throw IllegalStateException("imapFetchFailed")
                consume(uid,raw)
            }
        }
    }
    private fun launch(call:PluginCall,block:()->JSObject) {
        thread(name="tessera-sync-mail") {
            try { call.resolve(block()) }
            catch (error:Exception) {
                val known=setOf("mailboxFull","mailSizeRejected","mailStorageOrSizeRejected","smtpAuthenticationFailed","imapFetchFailed")
                val failure=when(error){
                    is java.net.SocketTimeoutException -> "mailTimeout"
                    is javax.net.ssl.SSLException -> "mailTlsFailed"
                    is java.net.ConnectException,is java.net.UnknownHostException -> "mailConnectionFailed"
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
            val (channel,hello)=smtpConnect(a,smtpStartTls(call))
            channel.use { ch ->
                val size=smtpSizeExtension.find(hello)
                val maximum=size?.groupValues?.get(1)?.toLongOrNull()
                if(maximum!=null && maximum>0 && mimeSize.toLong()>maximum)throw IllegalStateException("mailSizeRejected")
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
                val declaredSize=if(size!=null)" SIZE=$mimeSize" else ""
                ch.send("MAIL FROM:<$address>$declaredSize\r\n");smtpResponse(ch,250)
                ch.send("RCPT TO:<$address>\r\n");smtpResponse(ch,250)
                ch.send("DATA\r\n");smtpResponse(ch,354)
                ch.send(headers,flush=false)
                for(i in payload.indices step 76) ch.send(payload.substring(i,minOf(payload.length,i+76))+"\r\n",flush=false)
                ch.send(".\r\n");smtpResponse(ch,250)
                ch.send("QUIT\r\n")
            }
            JSObject()
        }
    }
    @PluginMethod fun fetch(call:PluginCall) {
        launch(call) {
            val a=account(call,"imap")
            val after=call.data.optLong("afterUid",0)
            val limit=call.getInt("limit") ?: 2
            if(after !in 0L..4_294_967_295L || limit !in 1..16) throw IllegalArgumentException()
            var validity=0L
            var uidNext=0L
            val messages=JSArray()
            var lastFetchedUid=after
            connect(a).use { ch ->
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
                val found=sortedSetOf<Long>()
                val start=after+1
                val end=minOf(uidNext-1,start+511)
                if(start<=end)fetchLiterals(ch,"a03","$start:$end","HEADER") { uid,raw ->
                    if(uid in start..end && header(raw.toString(Charsets.UTF_8),"X-Tessera-Wire")=="2")found.add(uid)
                }
                for(uid in found.take(limit)) {
                    lastFetchedUid=uid
                    fetchLiterals(ch,"a04",uid.toString(),"") { actual,raw ->
                        if(actual==uid){
                            val mime=raw.toString(Charsets.UTF_8)
                            val separator=Regex("\r?\n\r?\n").find(mime)
                            if(separator!=null){
                                val head=mime.substring(0,separator.range.first)
                                if(header(head,"X-Tessera-Wire")=="2"){
                                    val kind=header(head,"X-Tessera-Kind")
                                    val source=header(head,"X-Tessera-Source")
                                    val id=header(head,"X-Tessera-Id")
                                    val offset=header(head,"X-Tessera-Offset")?.toIntOrNull()
                                    val data=mime.substring(separator.range.last+1).replace(Regex("\\s"),"")
                                    if(kind in setOf("packet","receipt","chunk") && source!=null && id!=null &&
                                        offset!=null && data.length<=MAX_OUTBOUND_MAIL &&
                                        data.matches(Regex("[A-Za-z0-9+/=]+"))) {
                                        messages.put(JSObject().put("uid",uid).put("kind",kind)
                                            .put("source",source).put("id",id).put("offset",offset).put("payload",data))
                                    }else throw IllegalStateException("imapFetchFailed")
                                }else throw IllegalStateException("imapFetchFailed")
                            }else throw IllegalStateException("imapFetchFailed")
                        }
                    }
                }
                if(found.size<=limit && end>=start) lastFetchedUid=maxOf(lastFetchedUid,end)
                ch.send("a05 LOGOUT\r\n")
            }
            JSObject().apply {
                put("uidValidity",validity.toString())
                put("lastFetchedUid",lastFetchedUid.toString())
                put("messages",messages)
            }
        }
    }
}
