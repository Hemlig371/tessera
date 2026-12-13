use serde_json::{json,Value};
use std::{io::{Read,Write},path::PathBuf,process::{Command,Stdio},sync::Mutex,time::{Duration,Instant}};
use tauri::Manager;

const MAX_OUTBOUND_MAIL:usize=20*1024*1024;
pub(super) const MAX_INBOUND_MAIL:usize=22*1024*1024;

#[derive(Clone,PartialEq,Eq)]
pub(super) struct Account {
    pub(super) host:String, pub(super) port:u16, pub(super) user:String, pub(super) password:String,
}
fn field<'a>(v:&'a Value,k:&str,max:usize)->Result<&'a str,String>{
    let t=v.get(k).and_then(Value::as_str).ok_or("mailTransportFailed")?;
    if t.is_empty()||t.len()>max||t.bytes().any(|b|b<32||b==127){return Err("mailTransportFailed".into());}
    Ok(t)
}
fn account(v:&Value,kind:&str)->Result<Account,String>{
    let host=field(v,&format!("{kind}Host"),253)?;
    if !host.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'.'||b==b'-'){return Err("mailTransportFailed".into());}
    let port=v.get(format!("{kind}Port").as_str()).and_then(Value::as_u64).and_then(|x|u16::try_from(x).ok())
        .filter(|p|*p>0).ok_or("mailTransportFailed")?;
    Ok(Account{host:host.into(),port,user:field(v,"user",254)?.into(),password:field(v,"password",1024)?.into()})
}
fn quoted(t:&str)->String{format!("\"{}\"",t.replace('\\',"\\\\").replace('"',"\\\""))}
// Tauri installs the sidecar beside the executable (Contents/MacOS on macOS).
fn curl_path()->Result<PathBuf,String>{
    #[cfg(not(test))]
    let exe=std::env::current_exe().map_err(|_|"mailClientUnavailable")?;
    #[cfg(not(test))]
    let dir=exe.parent().filter(|p|p.is_absolute()).ok_or("mailClientUnavailable")?;
    // Cargo may launch tests under deps/ or build/<package>/<hash>/out/.
    // Use the same profile directory as tauri-build for tests only.
    #[cfg(test)]
    let dir=std::path::Path::new(env!("OUT_DIR")).ancestors()
        .find(|path|path.ends_with("build")).and_then(|path|path.parent())
        .filter(|p|p.is_absolute()).ok_or("mailClientUnavailable")?;
    let path=dir.join(if cfg!(windows){"tessera-curl.exe"}else{"tessera-curl"});
    if !path.symlink_metadata().is_ok_and(|m|m.is_file()){
        return Err("mailClientUnavailable".into());
    }
    Ok(path)
}

// Supply credentials through stdin to keep them out of process arguments.
fn curl(a:&Account,scheme:&str,urlpath:&str,extra:&[&str])->Result<String,String>{
    if !matches!(scheme,"smtps"|"smtp"){return Err("mailTransportFailed".into());}
    let binary=curl_path()?;
    let mut process=Command::new(&binary);
    process.current_dir(binary.parent().ok_or("mailClientUnavailable")?).env_remove("PATH");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW:u32=0x0800_0000;
        process.creation_flags(CREATE_NO_WINDOW);
    }
    process.args(["--disable","--config","-","--silent","--fail","--tlsv1.2",
        "--connect-timeout","12","--max-time","90","--max-filesize",&MAX_INBOUND_MAIL.to_string(),
        "--proto","=smtps,smtp","--ssl-reqd","--write-out","%{response_code}"]);
    #[cfg(target_os="macos")]
    process.arg("--ca-native");
    if let Some(bundle)=std::env::var_os("CURL_CA_BUNDLE").filter(|value|!value.is_empty()){
        // Schannel ignores curl's CA environment variable unless the bundle is passed explicitly.
        process.arg("--cacert").arg(bundle);
    }
    #[cfg(test)]
    if a.host=="localhost" {
        if let Some(cert)=std::env::var_os("TESSERA_TEST_CA"){process.arg("--cacert").arg(cert);}
    }
    process.args(extra);
    process.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child=process.spawn().map_err(|_|"mailClientUnavailable")?;
    let cfg=format!("url = {}\nuser = {}\n",
        quoted(&format!("{scheme}://{}:{port}/{urlpath}",a.host,port=a.port)),
        quoted(&format!("{}:{}",a.user,a.password)));
    child.stdin.take().ok_or("mailTransportFailed")?.write_all(cfg.as_bytes()).map_err(|_|"mailTransportFailed")?;
    let output=child.wait_with_output().map_err(|_|"mailTransportFailed")?;
    if !output.status.success(){
        return Err(transport_failure(scheme,output.status.code(),&output.stdout).into());
    }
    if output.stdout.len()>MAX_INBOUND_MAIL{return Err("mailTransportFailed".into());}
    String::from_utf8(output.stdout).map_err(|_|"mailTransportFailed".into())
}
// Report only fixed categories. Mail server replies can contain personal data.
fn transport_failure(scheme:&str,exit:Option<i32>,response:&[u8])->&'static str{
    if matches!(scheme,"smtps"|"smtp"){
        match response{
            b"452"|b"552"=>return "mailStorageOrSizeRejected",
            b"530"|b"534"|b"535"=>return "smtpAuthenticationFailed",
            _=>{}
        }
    }
    match (scheme,exit){
        ("smtps"|"smtp",Some(67))=>"smtpAuthenticationFailed",
        ("imaps",Some(67))=>"imapAuthenticationFailed",
        (_,Some(5|6|7))=>"mailConnectionFailed",
        (_,Some(28))=>"mailTimeout",
        (_,Some(35|51|58|59|60|77|83|90|91))=>"mailTlsFailed",
        ("smtps"|"smtp",_)=>"smtpSendFailed",
        _=>"imapFetchFailed",
    }
}
fn smtp_scheme(args:&Value)->Result<&'static str,String>{
    match args.get("smtpSecurity").and_then(Value::as_str){
        None|Some("tls")=>Ok("smtps"),
        Some("starttls")=>Ok("smtp"),
        _=>Err("mailTransportFailed".into()),
    }
}
type Tls = native_tls::TlsStream<std::net::TcpStream>;
static SMTP:Mutex<Option<(String,Account,&'static str,Smtp)>>=Mutex::new(None);
static IMAP:Mutex<Option<(String,Account,Imap)>>=Mutex::new(None);

fn session_id(args:&Value)->Option<&str>{
    args.get("sessionId").and_then(Value::as_str).filter(|id|uuid(id))
}

#[tauri::command]
pub async fn sync_mail_close(session_id:String)->Result<(),String>{
    tauri::async_runtime::spawn_blocking(move||{
        let mut smtp=SMTP.lock().map_err(|_|"mailTransportFailed")?;
        if smtp.as_ref().is_some_and(|(id,_,_,_)|id==&session_id){smtp.take();}
        drop(smtp);
        let mut imap=IMAP.lock().map_err(|_|"mailTransportFailed")?;
        if imap.as_ref().is_some_and(|(id,_,_)|id==&session_id){imap.take();}
        Ok::<(),String>(())
    }).await.map_err(|_|"mailTransportFailed")?
}

fn smtp_reply(stream:&mut impl Read,expected:&str)->Result<Option<u64>,String>{
    let lines=smtp_lines(stream,&[expected])?;
    Ok(size_extension(&lines).flatten())
}
fn size_extension(lines:&[String])->Option<Option<u64>>{
    lines.iter().find_map(|line|{
        let mut words=line.get(4..)?.split_ascii_whitespace();
        words.next()?.eq_ignore_ascii_case("SIZE").then(||words.next()?.parse::<u64>().ok().filter(|size|*size>0))
    })
}
fn smtp_io(error:std::io::Error)->String{
    use std::io::ErrorKind::*;
    match error.kind(){
        TimedOut|WouldBlock=>"mailTimeout",
        UnexpectedEof|ConnectionReset|ConnectionAborted|BrokenPipe|NotConnected=>"mailConnectionFailed",
        _=>"smtpSendFailed",
    }.into()
}
fn smtp_lines(stream:&mut impl Read,expected:&[&str])->Result<Vec<String>,String>{
    let deadline=Instant::now()+Duration::from_secs(18);
    let mut lines=Vec::new();
    let mut status=None;
    for _ in 0..64{
        let mut line=Vec::new();
        while !line.ends_with(b"\r\n"){
            if line.len()>=4096{return Err("smtpSendFailed".into());}
            if std::time::Instant::now()>=deadline{return Err("mailTimeout".into());}
            let mut byte=[0];
            stream.read_exact(&mut byte).map_err(smtp_io)?;
            line.push(byte[0]);
        }
        let line=std::str::from_utf8(&line).map_err(|_|"smtpSendFailed")?;
        let code=line.get(..3).ok_or("smtpSendFailed")?;
        if !expected.contains(&code){
            return Err(if code=="421"{"mailConnectionFailed"}else{transport_failure("smtps",None,code.as_bytes())}.into());
        }
        let code=code.as_bytes();
        if *status.get_or_insert([code[0],code[1],code[2]])!=code{return Err("smtpSendFailed".into());}
        let reply=&line[3..];
        if reply!="\r\n"&&!matches!(reply.as_bytes().first(),Some(b' '|b'-')){return Err("smtpSendFailed".into());}
        lines.push(line.trim_end_matches(&['\r','\n'][..]).to_owned());
        if !reply.starts_with('-'){return Ok(lines);}
    }
    Err("smtpSendFailed".into())
}
#[tauri::command]
pub async fn sync_mail_smtp_size(args:Value)->Result<Option<u64>,String>{
    tauri::async_runtime::spawn_blocking(move||smtp_size(&args)).await.map_err(|_|"mailTransportFailed")?
}
fn smtp_size(args:&Value)->Result<Option<u64>,String>{
    let account=account(args,"smtp")?;
    let scheme=smtp_scheme(args)?;
    let mut connection=Smtp::connect(&account,scheme)?;
    let limit=connection.size.flatten();
    if let Some(id)=session_id(args){
        if connection.supports_auth(){
            *SMTP.lock().map_err(|_|"mailTransportFailed")?=Some((id.into(),account,scheme,connection));
        }
    }else{
        let _=connection.stream.get_mut().write_all(b"QUIT\r\n");
    }
    Ok(limit)
}

// Keep libcurl's SASL selection when the server offers other mechanisms.
fn native_auth(hello:&[String])->Option<bool>{
    let mut plain=false;
    let mut login=false;
    for line in hello{
        let mut words=line.get(4..).unwrap_or("").split(|c:char|c.is_ascii_whitespace()||c=='=').filter(|word|!word.is_empty());
        if words.next().is_some_and(|word|word.eq_ignore_ascii_case("AUTH")){
            for mechanism in words{
                if mechanism.eq_ignore_ascii_case("PLAIN"){plain=true;}
                else if mechanism.eq_ignore_ascii_case("LOGIN"){login=true;}
                // libcurl only enables these with an OAuth bearer token. This
                // account configuration supplies a username and password.
                else if !mechanism.eq_ignore_ascii_case("XOAUTH2")&&!mechanism.eq_ignore_ascii_case("OAUTHBEARER"){return None;}
            }
        }
    }
    (plain||login).then_some(plain)
}

struct Smtp{
    stream:std::io::BufReader<Tls>,
    size:Option<Option<u64>>,
    auth_plain:Option<bool>,
    authenticated:bool,
    opened:Instant,
    last_used:Instant,
}
impl Smtp{
    fn connect(account:&Account,scheme:&str)->Result<Self,String>{
        let mut stream=crate::imap_transport::tcp(account,scheme)?;
        if scheme=="smtp"{
            smtp_reply(&mut stream,"220")?;
            smtp_command(&mut stream,"EHLO tessera.local\r\n","250")?;
            smtp_command(&mut stream,"STARTTLS\r\n","220").map_err(|_|"mailTlsFailed")?;
        }
        let mut stream=std::io::BufReader::new(crate::imap_transport::tls(account,stream)?);
        if scheme=="smtps"{smtp_reply(&mut stream,"220")?;}
        stream.get_mut().write_all(b"EHLO tessera.local\r\n").map_err(|_|"smtpSendFailed")?;
        let hello=smtp_lines(&mut stream,&["250"])?;
        Ok(Self{stream,size:size_extension(&hello),auth_plain:native_auth(&hello),authenticated:false,opened:Instant::now(),last_used:Instant::now()})
    }
    fn supports_auth(&self)->bool{self.auth_plain.is_some()}
    fn command(&mut self,command:&str,response:&str)->Result<(),String>{
        self.command_with_responses(command,&[response])
    }
    fn command_with_responses(&mut self,command:&str,responses:&[&str])->Result<(),String>{
        self.stream.get_mut().write_all(command.as_bytes()).map_err(smtp_io)?;
        smtp_lines(&mut self.stream,responses)?;
        Ok(())
    }
    fn prepare(&mut self,account:&Account,addr:&str,message:&str)->Result<(),String>{
        use base64::{engine::general_purpose::STANDARD,Engine};
        if self.size.flatten().is_some_and(|max|message.len() as u64>max){return Err("mailSizeRejected".into());}
        if !self.authenticated{
            if self.auth_plain.ok_or("smtpAuthenticationFailed")?{
                self.command(&format!("AUTH PLAIN {}\r\n",STANDARD.encode(format!("\0{}\0{}",account.user,account.password))),"235")?;
            }else{
                self.command("AUTH LOGIN\r\n","334")?;
                self.command(&format!("{}\r\n",STANDARD.encode(&account.user)),"334")?;
                self.command(&format!("{}\r\n",STANDARD.encode(&account.password)),"235")?;
            }
            self.authenticated=true;
        }
        let size=self.size.map(|_|format!(" SIZE={}",message.len())).unwrap_or_default();
        self.command(&format!("MAIL FROM:<{addr}>{size}\r\n"),"250")?;
        self.command_with_responses(&format!("RCPT TO:<{addr}>\r\n"),&["250","251","252"])?;
        self.command("DATA\r\n","354")
    }
    fn upload(&mut self,message:&str)->Result<(),String>{
        // MIME is generated locally: no line begins with a dot.
        let deadline=Instant::now()+Duration::from_secs(90);
        for block in message.as_bytes().chunks(64*1024){
            if Instant::now()>=deadline{return Err("mailTimeout".into());}
            self.stream.get_mut().write_all(block).map_err(smtp_io)?;
        }
        self.command(".\r\n","250")?;
        self.last_used=Instant::now();
        Ok(())
    }
}
fn smtp_command(stream:&mut (impl Read+Write),command:&str,response:&str)->Result<(),String>{
    stream.write_all(command.as_bytes()).map_err(|_|"smtpSendFailed")?;
    smtp_reply(stream,response)?;
    Ok(())
}
fn uuid(s:&str)->bool{
    s.len()==36&&s.bytes().enumerate().all(|(i,c)|if [8,13,18,23].contains(&i){c==b'-'}else{c.is_ascii_hexdigit()})
}
fn address(s:&str)->bool{
    s.len()<=254&&s.contains('@')&&s.bytes().all(|b|b.is_ascii_alphanumeric()||b".!#$%&'*+-/=?^_{|}~@".contains(&b))
}
fn mime(args:&Value)->Result<String,String>{
    let kind=field(args,"kind",10)?;
    let source=field(args,"source",36)?;
    let id=field(args,"id",36)?;
    let offset=args.get("offset").and_then(Value::as_i64).ok_or("mailTransportFailed")?;
    let payload=field(args,"payload",MAX_OUTBOUND_MAIL)?;
    let addr=field(args,"address",254)?;
    if !matches!(kind,"packet"|"receipt"|"chunk")||!uuid(source)||!uuid(id)||!address(addr)||
        (kind=="chunk"&&offset<0)||(kind!="chunk"&&offset!=-1)||
        !payload.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'+'||b==b'/'||b==b'='){
        return Err("mailTransportFailed".into());
    }
    let mut out=format!("From: <{addr}>\r\nTo: <{addr}>\r\nSubject: Sync data\r\nMIME-Version: 1.0\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: base64\r\nX-Tessera-Wire: 2\r\nX-Tessera-Kind: {kind}\r\nX-Tessera-Source: {source}\r\nX-Tessera-Id: {id}\r\nX-Tessera-Offset: {offset}\r\n\r\n");
    for row in payload.as_bytes().chunks(76){
        out.push_str(std::str::from_utf8(row).map_err(|_|"mailTransportFailed")?);
        out.push_str("\r\n");
    }
    if out.len()>MAX_OUTBOUND_MAIL{return Err("mailSizeRejected".into());}
    Ok(out)
}
#[tauri::command]
pub async fn sync_mail_send(app:tauri::AppHandle,args:Value)->Result<(),String>{
    let dir=app.path().app_data_dir().map_err(|_|"mailTransportFailed")?.join("operational/outbox");
    tauri::async_runtime::spawn_blocking(move||send(&args,dir)).await.map_err(|_|"mailTransportFailed")?
}
fn send(args:&Value,dir:PathBuf)->Result<(),String>{
        let a=account(args,"smtp")?;
        let scheme=smtp_scheme(args)?;
        let addr=field(&args,"address",254)?;
        if !address(addr){return Err("mailTransportFailed".into());}
        let message=mime(args)?;
        if let Some(id)=session_id(args){
            let mut reusable=SMTP.lock().map_err(|_|"mailTransportFailed")?;
            let saved=reusable.take();
            let (mut session,reused)=match saved{
                Some((token,owner,security,session)) if token==id&&owner==a&&security==scheme&&
                    session.last_used.elapsed()<Duration::from_secs(30)&&session.opened.elapsed()<Duration::from_secs(90)=>(session,true),
                _=>(Smtp::connect(&a,scheme)?,false),
            };
            // Keep curl's existing authentication support for other mechanisms.
            if session.supports_auth(){
                let prepared=match session.prepare(&a,addr,&message){
                    Err(error) if reused&&matches!(error.as_str(),"mailConnectionFailed"|"mailTimeout")=>{
                        session=Smtp::connect(&a,scheme)?;
                        session.prepare(&a,addr,&message)
                    },
                    result=>result,
                };
                match prepared{
                    Ok(())=>{
                        // A failed upload may already have reached the server. Let the journal retry it.
                        session.upload(&message)?;
                        *reusable=Some((id.into(),a,scheme,session));
                        return Ok(());
                    },
                    // No body was written. Preserve libcurl negotiation for
                    // servers that require a different AUTH or envelope exchange.
                    Err(error) if matches!(error.as_str(),"smtpAuthenticationFailed"|"smtpSendFailed")=>{},
                    Err(error)=>return Err(error),
                }
            }
        }

        std::fs::create_dir_all(&dir).map_err(|_|"mailTransportFailed")?;
        let name=format!("mail-{}-{}.eml",std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                .map_err(|_|"mailTransportFailed")?.as_nanos());
        let file=dir.join(name);
        let outcome=(||{
            let mut opts=std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]{use std::os::unix::fs::OpenOptionsExt;opts.mode(0o600);}
            opts.open(&file).map_err(|_|"mailTransportFailed")?.write_all(message.as_bytes())
                .map_err(|_|"mailTransportFailed")?;
            curl(&a,scheme,"",&["--mail-from",addr,"--mail-rcpt",addr,"--upload-file",
                file.to_str().ok_or("mailTransportFailed")?])?;
            Ok::<(),String>(())
        })();
        let _=std::fs::remove_file(&file);
        outcome
}
pub(super) fn header<'a>(head:&'a str,key:&str)->Option<&'a str>{
    head.lines().find_map(|line|line.split_once(':')
        .filter(|(name,_)|name.eq_ignore_ascii_case(key)).map(|(_,value)|value.trim()))
}
fn message(uid:u64,text:&str)->Option<Value>{
    let (head,data)=text.split_once("\r\n\r\n").or_else(||text.split_once("\n\n"))?;
    if header(head,"X-Tessera-Wire")?!="2"{return None;}
    let kind=header(head,"X-Tessera-Kind")?;
    let source=header(head,"X-Tessera-Source")?;
    let id=header(head,"X-Tessera-Id")?;
    let offset=header(head,"X-Tessera-Offset")?.parse::<i64>().ok()?;
    if !matches!(kind,"packet"|"receipt"|"chunk")||!uuid(source)||!uuid(id)||
       (kind=="chunk"&&offset<0)||(kind!="chunk"&&offset!=-1){return None;}
    let payload:String=data.chars().filter(|c|!c.is_ascii_whitespace()).collect();
    if payload.is_empty()||payload.len()>MAX_OUTBOUND_MAIL||
       !payload.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'+'||b==b'/'||b==b'='){return None;}
    Some(json!({"uid":uid,"kind":kind,"source":source,"id":id,"offset":offset,"payload":payload}))
}
#[tauri::command]
pub async fn sync_mail_fetch(args:Value)->Result<Value,String>{
    tauri::async_runtime::spawn_blocking(move||fetch(&args)).await.map_err(|_|"mailTransportFailed")?
}
fn fetch(args:&Value)->Result<Value,String>{
    let a=account(args,"imap")?;
    let after=args.get("afterUid").and_then(Value::as_u64).filter(|uid|*uid<=u32::MAX as u64)
        .ok_or("imapMailboxFailed")?;
    let limit=args.get("limit").and_then(Value::as_u64).filter(|n|(1..=16).contains(n))
        .ok_or("imapMailboxFailed")? as usize;
    let Some(id)=session_id(args) else{return Imap::open(&a)?.page(after,limit);};
    let mut reusable=IMAP.lock().map_err(|_|"mailTransportFailed")?;
    let saved=reusable.take().filter(|(token,owner,_)|token==id&&owner==&a);
    let (mut connection,reused)=match saved{
        Some((_,_,connection)) if connection.opened.elapsed()<Duration::from_secs(60)=>(connection,true),
        Some((_,_,connection))=>(connection.reopen(&a)?,false),
        None=>(Imap::open(&a)?,false),
    };
    let result=match connection.page(after,limit){
        Ok(page)=>page,
        // A grouped read is safe to retry. Keep an enumerated window across
        // connections only when the mailbox generation still matches.
        Err(_) if reused||limit>1=>{
            let retry_limit=if connection.window.is_some(){1}else{limit};
            connection=connection.reopen(&a)?;
            connection.page(after,retry_limit)?
        },
        Err(error)=>return Err(error),
    };
    *reusable=Some((id.into(),a,connection));
    Ok(result)
}
struct Imap{
    session:imap::Session<crate::imap_transport::BoundedStream<Tls>>,
    validity:u32,
    next:u32,
    opened:Instant,
    window:Option<(u64,u64,Vec<crate::imap_transport::Candidate>)>,
}
impl Imap{
    fn open(a:&Account)->Result<Self,String>{
        let mut session=crate::imap_transport::open(a)?;
        let mailbox=session.examine("INBOX").map_err(|e|crate::imap_transport::failure(e,"imapMailboxFailed"))?;
        let (validity,next)=match (mailbox.uid_validity,mailbox.uid_next){
            (Some(validity),Some(next)) if validity>0&&next>0 => (validity,next),
            _=>{
                let status=session.status("INBOX","(UIDVALIDITY UIDNEXT)")
                    .map_err(|e|crate::imap_transport::failure(e,"imapMailboxFailed"))?;
                let validity=status.uid_validity.filter(|value|*value>0).ok_or("imapMailboxFailed")?;
                let next=status.uid_next.filter(|value|*value>0).ok_or("imapMailboxFailed")?;
                (validity,next)
            }
        };
        Ok(Self{session,validity,next,opened:Instant::now(),window:None})
    }
    fn reopen(self,account:&Account)->Result<Self,String>{
        let validity=self.validity;
        let window=self.window;
        drop(self.session);
        let mut next=Self::open(account)?;
        if next.validity==validity{next.window=window;}
        Ok(next)
    }
    fn page(&mut self,after:u64,limit:usize)->Result<Value,String>{
        let start=after+1;
        let mut end=u64::from(self.next-1).min(start+511);
        let mut messages=Vec::new();
        let mut invalid_messages=Vec::new();
        let mut last=after;
        if start<=end{
            let found=match self.window.take(){
                Some((cursor,previous_end,uids)) if cursor==after=>{
                    end=previous_end;
                    uids
                },
                _=>crate::imap_transport::candidate_uids(&mut self.session,start as u32,end as u32)?,
            };
            self.window=Some((after,end,found.clone()));
            let mut selected=Vec::new();
            let mut budget=MAX_INBOUND_MAIL;
            for candidate in found.iter().take(limit){
                let size=candidate.size.min(MAX_INBOUND_MAIL);
                if size>budget{break;}
                budget-=size;
                selected.push(candidate.uid);
            }
            if !selected.is_empty(){
                let bodies=crate::imap_transport::bodies(&mut self.session,&selected)?;
                let mut bytes=0;
                for (uid,raw) in selected.into_iter().zip(bodies){
                    if let Some(raw)=raw{
                        if bytes+raw.len()>MAX_INBOUND_MAIL{break;}
                        bytes+=raw.len();
                        let raw=String::from_utf8_lossy(&raw);
                        if let Some(item)=message(u64::from(uid),&raw){
                            messages.push(item);
                        }else{
                            let head=raw.split_once("\r\n\r\n").or_else(||raw.split_once("\n\n")).map_or(raw.as_ref(),|(head,_)|head);
                            invalid_messages.push(json!({"uid":uid,"source":header(head,"X-Tessera-Source")}));
                        }
                    }
                    last=u64::from(uid);
                }
            }
            let remaining:Vec<_>=found.into_iter().filter(|item|u64::from(item.uid)>last).collect();
            if remaining.is_empty(){last=end;self.window=None;}
            else{self.window=Some((last,end,remaining));}
        }
        Ok(json!({"uidValidity":self.validity.to_string(),"lastFetchedUid":last.to_string(),"messages":messages,"invalidMessages":invalid_messages}))
    }
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]
    #[ignore = "launch the isolated TLS mail server first"]
    fn native_mail_roundtrip(){
        let dir=tempfile::tempdir().unwrap();
        let args=json!({"smtpHost":"localhost","smtpPort":3465,"imapHost":"localhost","imapPort":3993,
          "user":"sync","password":"ci-password","address":"sync@localhost","kind":"packet",
          "source":"12345678-1234-4123-8123-123456789abc","id":"87654321-4321-4433-8433-123456789abc",
          "offset":-1,"payload":"QUJD".repeat(4_800_000),"afterUid":0,"limit":16});
        smtp_size(&args).expect("SMTP SIZE probe");
        send(&args,dir.path().to_owned()).expect("SMTP self-delivery");
        for _ in 0..12 {
            let result=fetch(&args).expect("IMAP fetch");
            if result["messages"].as_array().unwrap().iter().any(|m|m["payload"]==args["payload"]){return;}
            std::thread::sleep(std::time::Duration::from_millis(400));
        }
        panic!("Sent message missing in INBOX");
    }
    #[test]
    #[ignore = "launch the isolated TLS mail server first"]
    fn native_mail_session_roundtrip(){
        let dir=tempfile::tempdir().unwrap();
        let mut args=json!({"smtpHost":"localhost","smtpPort":3465,"imapHost":"localhost","imapPort":3993,
          "user":"session","password":"ci-password","address":"session@localhost","kind":"packet",
          "source":"12345678-1234-4123-8123-123456789abc","id":"87654321-4321-4433-8433-123456789abc",
          "offset":-1,"payload":"c2Vzc2lvbi1maXh0dXJl","afterUid":0,"limit":16,
          "sessionId":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"});
        smtp_size(&args).unwrap();
        send(&args,dir.path().to_owned()).unwrap();
        let smtp_opened=SMTP.lock().unwrap().as_ref().unwrap().3.opened;
        for suffix in ["abc","abd","abe"]{
            args["id"]=json!(format!("87654321-4321-4433-8433-123456789{suffix}"));
            send(&args,dir.path().to_owned()).unwrap();
        }
        assert_eq!(SMTP.lock().unwrap().as_ref().unwrap().3.opened,smtp_opened);
        let page=fetch(&args).unwrap();
        let opened=IMAP.lock().unwrap().as_ref().unwrap().2.opened;
        assert_eq!(page["messages"].as_array().unwrap().len(),4);
        args["afterUid"]=json!(page["lastFetchedUid"].as_str().unwrap().parse::<u64>().unwrap());
        let next=fetch(&args).unwrap();
        assert_eq!(next["messages"].as_array().unwrap().len(),0);
        assert_eq!(IMAP.lock().unwrap().as_ref().unwrap().2.opened,opened);
        SMTP.lock().unwrap().take();
        IMAP.lock().unwrap().take();
    }
    #[test]
    fn smtp_size_is_read_from_multiline_ehlo(){
        let mut reply=&b"250-mail fixture\r\n250-SIZE 10485760\r\n250 AUTH PLAIN\r\n"[..];
        assert_eq!(smtp_reply(&mut reply,"250"),Ok(Some(10_485_760)));
        let mut reply=&b"250 mail fixture\r\n"[..];
        assert_eq!(smtp_reply(&mut reply,"250"),Ok(None));
        let mut reply=&b"454 TLS unavailable\r\n"[..];
        assert!(smtp_reply(&mut reply,"220").is_err());
    }
    #[test]
    fn native_smtp_preserves_auth_selection_and_final_confirmation(){
        assert_eq!(native_auth(&["250-AUTH=LOGIN PLAIN".into()]),Some(true));
        assert_eq!(native_auth(&["250 AUTH LOGIN".into()]),Some(false));
        assert_eq!(native_auth(&["250 AUTH PLAIN CRAM-MD5".into()]),None);
        assert_eq!(native_auth(&["250 AUTH PLAIN LOGIN XOAUTH2".into()]),Some(true));
        assert!(smtp_lines(&mut &b"251 User not local; will forward\r\n"[..],&["250","251","252"]).is_ok());
        assert!(smtp_lines(&mut &b"252 Accepted\r\n"[..],&["250","251","252"]).is_ok());
        assert!(smtp_lines(&mut &b"250-first\r\n251 second\r\n"[..],&["250","251","252"]).is_err());
        assert!(smtp_reply(&mut &b"251 No final confirmation\r\n"[..],"250").is_err());
        assert_eq!(smtp_reply(&mut &b"552 Not accepted\r\n"[..],"250"),Err("mailStorageOrSizeRejected".into()));
    }
    #[test]fn bounded_uid_and_plaintext_rejection(){
        assert_eq!(transport_failure("smtps",Some(55),b"452"),"mailStorageOrSizeRejected");
        assert_eq!(transport_failure("smtps",Some(55),b"552"),"mailStorageOrSizeRejected");
        assert_eq!(transport_failure("smtps",Some(55),b"535"),"smtpAuthenticationFailed");
        assert_eq!(transport_failure("imaps",Some(67),b""),"imapAuthenticationFailed");
        assert_eq!(transport_failure("smtps",Some(60),b"000"),"mailTlsFailed");
        assert_eq!(transport_failure("smtps",Some(55),b"554"),"smtpSendFailed");
        assert!(message(3,"Subject: private\r\n\r\nplaintext").is_none());
        assert!(!address("evil\r\nX-A: test@x.org"));
        let payload=json!({"kind":"packet","source":"12345678-1234-4123-8123-123456789abc",
            "id":"87654321-4321-4433-8433-123456789abc","offset":-1,
            "address":"sync@example.org","payload":"Y2lwaGVydGV4dA=="});
        let sent=mime(&payload).unwrap();
        assert!(sent.contains("Subject: Sync data"));
        assert!(sent.contains("X-Tessera-Wire: 2"));
        assert!(!sent.contains("private plaintext"));
        assert!(message(1,&sent).is_some());
        let mut forged=payload.clone();
        forged["source"]=json!("bad\\r\\nX-Tessera-Wire: 2");
        assert!(mime(&forged).is_err());
        assert!(message(1,"X-Tessera-Wire: 2\\r\\nX-Tessera-Kind: packet\\r\\n\\r\\nYWJj").is_none());
    }
}
