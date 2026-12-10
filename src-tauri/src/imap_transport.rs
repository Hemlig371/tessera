use std::{
    io::{self, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    time::{Duration, Instant},
};

use imap::{Client, Session};
use native_tls::{Certificate, Protocol, TlsConnector, TlsStream};

use crate::sync_mail::Account;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(12);
const IO_TIMEOUT: Duration = Duration::from_secs(18);
const SESSION_TIMEOUT: Duration = Duration::from_secs(90);
const RESPONSE_BUDGET: usize = 48 * 1024 * 1024;

pub(super) struct BoundedStream<T> {
    stream: T,
    remaining: usize,
    deadline: Instant,
}

impl<T: Read> Read for BoundedStream<T> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if Instant::now() >= self.deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
        if buffer.is_empty() {
            return Ok(0);
        }
        if self.remaining == 0 {
            return Err(io::ErrorKind::InvalidData.into());
        }
        let length = buffer.len().min(self.remaining);
        let read = self.stream.read(&mut buffer[..length])?;
        self.remaining -= read;
        Ok(read)
    }
}

impl<T: Write> Write for BoundedStream<T> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.stream.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.stream.flush()
    }
}

fn proxy_for(host: &str, scheme: &str) -> Result<Option<url::Url>, &'static str> {
    let no_proxy = std::env::var("no_proxy")
        .or_else(|_| std::env::var("NO_PROXY"))
        .unwrap_or_default();
    if no_proxy.split(',').map(str::trim).any(|item| {
        let domain = item.trim_start_matches('.');
        item == "*"
            || host.eq_ignore_ascii_case(domain)
            || host.to_ascii_lowercase().ends_with(&format!(".{}", domain.to_ascii_lowercase()))
    }) {
        return Ok(None);
    }
    let proxy_keys = [format!("{scheme}_proxy"), format!("{}_PROXY",scheme.to_ascii_uppercase()), "all_proxy".into(), "ALL_PROXY".into()];
    let proxy = proxy_keys
        .iter()
        .filter_map(|key| std::env::var(key).ok())
        .find(|value| !value.is_empty());
    proxy.map(|value| {
        let proxy = url::Url::parse(&value).map_err(|_| "mailConnectionFailed")?;
        if proxy.scheme() != "http" || proxy.host_str().is_none()
            || !proxy.username().is_empty() || proxy.password().is_some()
        {
            return Err("mailConnectionFailed");
        }
        Ok(proxy)
    }).transpose()
}

pub(super) fn tcp(account: &Account, scheme: &str) -> Result<TcpStream, &'static str> {
    let proxy = proxy_for(&account.host, scheme)?;
    let (host, port) = proxy.as_ref().map_or((account.host.as_str(), account.port), |proxy| {
        (proxy.host_str().unwrap(), proxy.port_or_known_default().unwrap_or(80))
    });
    let addresses = (host, port).to_socket_addrs().map_err(|_| "mailConnectionFailed")?;
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    let mut stream = addresses
        .filter_map(|address| {
            let remaining = deadline.saturating_duration_since(Instant::now());
            (!remaining.is_zero()).then(|| TcpStream::connect_timeout(&address, remaining).ok()).flatten()
        })
        .next()
        .ok_or("mailConnectionFailed")?;
    stream.set_read_timeout(Some(IO_TIMEOUT)).map_err(|_| "mailConnectionFailed")?;
    stream.set_write_timeout(Some(IO_TIMEOUT)).map_err(|_| "mailConnectionFailed")?;
    if proxy.is_some() {
        let target = format!("{}:{}", account.host, account.port);
        write!(stream, "CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n")
            .map_err(|_| "mailConnectionFailed")?;
        let mut reply = Vec::new();
        let deadline = Instant::now() + IO_TIMEOUT;
        while !reply.ends_with(b"\r\n\r\n") {
            if reply.len() >= 8192 || Instant::now() >= deadline {
                return Err("mailConnectionFailed");
            }
            let mut byte = [0];
            stream.read_exact(&mut byte).map_err(|_| "mailConnectionFailed")?;
            reply.push(byte[0]);
        }
        if !(reply.starts_with(b"HTTP/1.1 200 ") || reply.starts_with(b"HTTP/1.0 200 ")) {
            return Err("mailConnectionFailed");
        }
    }
    Ok(stream)
}

struct Plain<'a>(&'a Account);
impl imap::Authenticator for Plain<'_> {
    type Response = String;
    fn process(&self, _: &[u8]) -> String {
        format!("\0{}\0{}", self.0.user, self.0.password)
    }
}

pub(super) fn tls(account: &Account, stream: TcpStream) -> Result<TlsStream<TcpStream>, &'static str> {
    let mut connector = TlsConnector::builder();
    connector.min_protocol_version(Some(Protocol::Tlsv12));
    let bundle = std::env::var_os("CURL_CA_BUNDLE").filter(|value| !value.is_empty());
    #[cfg(test)]
    let bundle = bundle.or_else(|| {
        if account.host == "localhost" { std::env::var_os("TESSERA_TEST_CA") } else { None }
    });
    if let Some(file) = bundle {
        let pem = std::fs::read(file).map_err(|_| "mailTlsFailed")?;
        let pem = std::str::from_utf8(&pem).map_err(|_| "mailTlsFailed")?;
        let mut count = 0;
        for part in pem.split_inclusive("-----END CERTIFICATE-----") {
            if let Some(start) = part.find("-----BEGIN CERTIFICATE-----") {
                let cert = Certificate::from_pem(part[start..].as_bytes()).map_err(|_| "mailTlsFailed")?;
                connector.add_root_certificate(cert);
                count += 1;
            }
        }
        if count == 0 {
            return Err("mailTlsFailed");
        }
    }
    connector.build().map_err(|_| "mailTlsFailed")?
        .connect(&account.host, stream).map_err(|_| "mailTlsFailed")
}

pub(super) fn open(account: &Account) -> Result<Session<BoundedStream<TlsStream<TcpStream>>>, &'static str> {
    let stream = tls(account, tcp(account,"imaps")?)?;
    let mut stream = BoundedStream {
        stream,
        remaining: RESPONSE_BUDGET,
        deadline: Instant::now() + SESSION_TIMEOUT,
    };
    let greeting = control_line(&mut stream)?;
    if !greeting.starts_with(b"* OK") {
        return Err("imapMailboxFailed");
    }
    stream.write_all(b"tessera-cap CAPABILITY\r\n").map_err(|_| "imapMailboxFailed")?;
    let mut plain = false;
    for _ in 0..32 {
        let line = control_line(&mut stream)?;
        if line.starts_with(b"* CAPABILITY ") {
            plain = line.split(|byte| byte.is_ascii_whitespace())
                .any(|token| token.eq_ignore_ascii_case(b"AUTH=PLAIN"));
        }
        if let Some(status) = line.strip_prefix(b"tessera-cap ") {
            if !status.starts_with(b"OK") {
                return Err("imapMailboxFailed");
            }
            let client = Client::new(stream);
            return if plain {
                client.authenticate("PLAIN", &Plain(account)).map_err(|(error, _)| failure(error, "imapAuthenticationFailed"))
            } else {
                client.login(&account.user, &account.password).map_err(|(error, _)| failure(error, "imapAuthenticationFailed"))
            };
        }
    }
    Err("imapMailboxFailed")
}

fn control_line(stream: &mut impl Read) -> Result<Vec<u8>, &'static str> {
    let mut line = Vec::new();
    while line.len() < 16 * 1024 {
        let mut byte = [0];
        stream.read_exact(&mut byte)
            .map_err(|error| failure(imap::Error::Io(error), "imapMailboxFailed"))?;
        line.push(byte[0]);
        if line.ends_with(b"\r\n") {
            return Ok(line);
        }
    }
    Err("imapMailboxFailed")
}

pub(super) fn failure(error: imap::Error, phase: &'static str) -> &'static str {
    if let imap::Error::Io(error) = error {
        return match error.kind(){
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => "mailTimeout",
            io::ErrorKind::UnexpectedEof | io::ErrorKind::ConnectionReset |
                io::ErrorKind::ConnectionAborted | io::ErrorKind::BrokenPipe => "mailConnectionFailed",
            _ => phase,
        };
    }
    phase
}

#[derive(Clone,Copy,Debug,PartialEq,Eq)]
pub(super) struct Candidate {
    pub uid:u32,
    pub size:usize,
}

pub(super) fn candidate_uids<T: Read + Write>(session:&mut Session<T>,start:u32,end:u32)->Result<Vec<Candidate>,&'static str>{
    let replies=session.uid_fetch(format!("{start}:{end}"),"(UID RFC822.SIZE BODY.PEEK[HEADER])")
        .map_err(|error|failure(error,"imapFetchFailed"))?;
    let mut found=Vec::new();
    for reply in replies.iter(){
        let Some(header)=reply.header() else{continue;};
        let uid=reply.uid.ok_or("imapFetchFailed")?;
        if (start..=end).contains(&uid)&&super::sync_mail::header(&String::from_utf8_lossy(header),"X-Tessera-Wire")==Some("2"){
            let size=reply.size.filter(|size|*size>0).map(|size|size as usize)
                .unwrap_or(super::sync_mail::MAX_INBOUND_MAIL);
            found.push(Candidate{uid,size});
        }
    }
    found.sort_unstable_by_key(|item|item.uid);
    found.dedup_by_key(|item|item.uid);
    Ok(found)
}

pub(super) fn bodies<T: Read + Write>(session:&mut Session<T>,uids:&[u32])->Result<Vec<Option<Vec<u8>>>,&'static str>{
    let set=uids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let replies=session.uid_fetch(set,"(UID BODY.PEEK[])").map_err(|error|failure(error,"imapFetchFailed"))?;
    uids.iter().map(|uid|{
        let mut matching=replies.iter().filter(|reply|reply.uid==Some(*uid)).peekable();
        if matching.peek().is_none(){
            // A UID can vanish between header enumeration and body fetch.
            return Ok(None);
        }
        let body=matching.find_map(|reply|reply.body()).ok_or("imapFetchFailed")?;
        if body.len()>super::sync_mail::MAX_INBOUND_MAIL{return Err("imapFetchFailed");}
        Ok(Some(body.to_vec()))
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct Scripted {
        input: io::Cursor<Vec<u8>>,
        written: std::rc::Rc<std::cell::RefCell<Vec<u8>>>,
    }

    impl Read for Scripted {
        fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
            self.input.read(bytes)
        }
    }

    impl Write for Scripted {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.written.borrow_mut().extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }

    #[test]
    fn enumerates_headers_without_server_search() {
        let ordinary = "Subject: private\r\n\r\n";
        let sync = "Subject: Sync data\r\nx-tessera-wire:\t2\r\n\r\n";
        let transcript = format!("a1 OK login\r\n* 1 FETCH (UID 6 BODY[HEADER] {{{}}}\r\n{})\r\n* 2 FETCH (BODY[HEADER] {{{}}}\r\n{} UID 7 RFC822.SIZE 123)\r\na2 OK fetched\r\n", ordinary.len(), ordinary, sync.len(), sync);
        let written = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let stream = Scripted { input: io::Cursor::new(transcript.into_bytes()), written: written.clone() };
        let mut session = Client::new(stream).login("fixture", "isolated").unwrap();
        assert_eq!(candidate_uids(&mut session, 1, 10), Ok(vec![Candidate{uid:7,size:123}]));
        let commands = String::from_utf8_lossy(&written.borrow()).into_owned();
        assert!(commands.contains("UID FETCH 1:10 (UID RFC822.SIZE BODY.PEEK[HEADER])\r\n"));
        assert!(!commands.contains("SEARCH"));
    }

    #[test]
    fn reads_the_requested_literal_after_unsolicited_flags_without_marking_seen() {
        let transcript = b"a1 OK login\r\n* 1 FETCH (UID 99 FLAGS (\\Seen))\r\n\
            * 2 FETCH (UID 7 FLAGS ())\r\n* 2 FETCH (BODY[] {4}\r\ndata UID 7)\r\na2 OK fetched\r\n";
        let written = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let stream = Scripted { input: io::Cursor::new(transcript.to_vec()), written: written.clone() };
        let mut session = Client::new(stream).login("fixture", "isolated").unwrap();
        assert_eq!(bodies(&mut session, &[7, 8]), Ok(vec![Some(b"data".to_vec()),None]));
        assert!(String::from_utf8_lossy(&written.borrow()).contains("UID FETCH 7,8 (UID BODY.PEEK[])\r\n"));
    }
}
