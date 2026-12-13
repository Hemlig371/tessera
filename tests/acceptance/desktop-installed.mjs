import assert from 'node:assert/strict';
import {execFileSync,spawn,spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createServer,connect} from 'node:net';
import {createServer as tlsServer} from 'node:tls';
import {homedir,tmpdir} from 'node:os';
import {dirname,join,toNamespacedPath} from 'node:path';
import {fileURLToPath} from 'node:url';
import {address,password,invitation,fixture,startMailbox,stop,waitFor} from './isolated-mailbox.mjs';

const windows=process.platform==='win32';
assert.ok(windows||process.platform==='darwin');
assert.equal(process.env.GITHUB_ACTIONS,'true');
const [, , binary,mode,transfer]=process.argv;
assert.ok(!mode||(['seed','verify'].includes(mode)&&transfer));
assert.ok(binary);
const dir=await mkdtemp(join(tmpdir(),'tessera-installed-'));
const profile=join(windows?process.env.APPDATA:join(homedir(),'Library','Application Support'),'app.tessera.personal');
const curlPath=join(dirname(binary),windows?'tessera-curl.exe':'tessera-curl');
const version=execFileSync(curlPath,['--disable','--version'],{encoding:'utf8'});
assert.match(version,/^curl 8\.24\.0 /);
assert.match(version,/Protocols:.*\bsmtp\s+smtps\b/);
assert.match(version,windows?/Schannel/i:/OpenSSL\/3\.5\.10/);
if(!windows)execFileSync('codesign',['--verify','--strict',curlPath]);
const vault=fileURLToPath(new URL('./windows-vault.ps1',import.meta.url));
const ps=(...args)=>execFileSync('powershell.exe',['-NoProfile','-NonInteractive',...args],{stdio:'ignore',timeout:15000});
const config=join(profile,'workspace.path');
const prior=await readFile(config).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
const targets=[];
const sockets=new Set();
let server,app,proxy,priorKeychains,challenge;
let refused=false;
const keychain=join(dir,'tessera.keychain-db');
const tunnelCounts={smtp:0,imap:0};
let appStatus='';
const destinations=new Map([['smtp.mail.ru:465',3465],['imap.mail.ru:993',3993]]);
try{
  const mailbox=await startMailbox(dir,curlPath);
  const {cert}=mailbox;
  server=mailbox.server;
  if(mode==='verify')await mailbox.importMessages(transfer);

  if(!mode){
    // Both an untrusted chain and a trusted certificate for another name must fail.
    for(const args of [['smtps://localhost:3465'],['--cacert',cert,'--resolve',
      'wrong.invalid:3465:127.0.0.1','smtps://wrong.invalid:3465']]){
      const result=spawnSync(curlPath,['--disable','--noproxy','*','--max-time','8',...args]);
      assert.ok([60,35,51].includes(result.status),'invalid TLS endpoint accepted or unavailable: '+result.status);
    }
    // Reject native AUTH before DATA, then route the fallback to real GreenMail.
    challenge=tlsServer({pfx:await readFile(join(dir,'server.p12')),passphrase:'changeit'},socket=>{
      socket.on('error',()=>socket.destroy());
      socket.write('220 localhost fixture\r\n');
      let input='';
      socket.on('data',chunk=>{
        input+=chunk.toString();
        if(!input.endsWith('\r\n'))return;
        if(input.startsWith('EHLO '))socket.write('250-localhost\r\n250 AUTH PLAIN\r\n');
        else if(input.startsWith('AUTH PLAIN ')){
          refused=true;
          socket.end('535 try another mechanism\r\n');
        }else socket.destroy();
        input='';
      });
    });
    await new Promise(resolve=>challenge.listen(0,'127.0.0.1',resolve));
  }

  // Only the packaged app's child processes use this proxy. It never connects off-loopback.
  proxy=createServer(socket=>{
    sockets.add(socket);
    socket.on('close',()=>sockets.delete(socket));
    socket.on('error',()=>socket.destroy());
    let request=Buffer.alloc(0);
    function readHeader(chunk){
      request=Buffer.concat([request,chunk]);
      if(request.length>8192){socket.destroy();return;}
      const end=request.indexOf('\r\n\r\n');
      if(end<0)return;
      socket.off('data',readHeader);
      const target=/^CONNECT ([^ ]+) HTTP\/1\.[01]\r\n/.exec(request.toString('ascii'))?.[1];
      const port=destinations.get(target);
      if(!port){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}
      tunnelCounts[port===3465?'smtp':'imap']++;
      const upstream=connect(port===3465&&challenge&&!refused?challenge.address().port:port,'127.0.0.1',()=>{
        socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
        upstream.write(request.subarray(end+4));
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on('error',()=>socket.destroy());
      socket.on('close',()=>upstream.destroy());
    }
    socket.on('data',readHeader);
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  const proxyUrl='http://127.0.0.1:'+proxy.address().port;
  const env={...process.env,ALL_PROXY:proxyUrl,all_proxy:proxyUrl,NO_PROXY:'',no_proxy:'',CURL_CA_BUNDLE:cert};
  for(const name of Object.keys(env))if(name.toUpperCase()==='PATH')delete env[name];
  env.PATH=dir;
  if(!windows){
    priorKeychains=execFileSync('security',['list-keychains','-d','user'],{encoding:'utf8'})
      .trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line.trim()));
    const keychainPassword=randomBytes(24).toString('hex');
    execFileSync('security',['create-keychain','-p',keychainPassword,keychain],{stdio:'ignore'});
    execFileSync('security',['unlock-keychain','-p',keychainPassword,keychain],{stdio:'ignore'});
    execFileSync('security',['list-keychains','-d','user','-s',keychain,...priorKeychains],{stdio:'ignore'});
  }
  for(const [name,value] of [
    ['mail-credentials',JSON.stringify({address,password})],
    ['group-key',mode?invitation:'tessera-workspace:1:'+randomBytes(32).toString('base64')],
  ]){
    const target='app.tessera.personal.workspace.v1.'+name;
    if(windows)execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',vault,'store',target],{input:value,stdio:['pipe','ignore','ignore'],timeout:15000});
    // The records are random fixtures on a disposable hosted runner. Avoid a Keychain UI prompt.
    else execFileSync('security',['add-generic-password','-a','tessera','-s',target,'-w',value,'-A',keychain],{stdio:'ignore'});
    targets.push(target);
  }
  await mkdir(profile,{recursive:true});
  const left=join(dir,'left'),right=join(dir,'right');
  await mkdir(left);await mkdir(right);
  const data=mode?fixture(1):randomBytes(614400);
  function launch(){
    appStatus='';
    const child=spawn(binary,['--sync'],{env,stdio:['ignore','ignore','pipe']});
    child.stderr.on('data',chunk=>{appStatus=(appStatus+chunk.toString('utf8')).slice(-1024);});
    return child;
  }
  if(mode!=='verify'){
    await writeFile(join(left,'fixture.bin'),data);
    await writeFile(config,toNamespacedPath(await realpath(left)));
    app=launch();
    await waitFor(()=>mailbox.uids().length,'Packaged desktop app did not deliver mail');
    if(!mode)assert.ok(refused&&tunnelCounts.smtp===2,'expected native AUTH followed by one fallback');
    await stop(app);
  }
  if(mode==='seed'){
    await mailbox.exportMessages(transfer,mailbox.uids());
    console.log('Installed desktop app sent a file through isolated SMTPS.');
  }else{
    await writeFile(config,toNamespacedPath(await realpath(right)));
    app=launch();
    await waitFor(async()=>{
      const name=mode==='verify'?'android.bin':'fixture.bin';
      const actual=await readFile(join(right,name)).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      return actual?.equals(mode==='verify'?fixture(2):data);
    },'Packaged desktop app did not restore the exact file');
    console.log(mode==='verify'?'Installed desktop app restored the exact file sent by Android.':
      'Packaged desktop app passed a binary round trip through isolated SMTPS and IMAPS.');
  }
}catch(error){
  const status=appStatus.split(/\r?\n/).filter(line=>/^(Tessera: sync (?:frontend connected|settings loaded)|Почта приняла:|Обмен не завершён|Сначала настройте|Не удалось)/.test(line));
  console.error('Installed-app diagnosis', {tunnelCounts,exitCode:app?.exitCode,status});
  throw error;
}finally{
  await stop(app);
  for(const socket of sockets)socket.destroy();
  if(challenge)challenge.close();
  if(proxy)await new Promise(resolve=>proxy.close(resolve));
  await stop(server);
  for(const target of targets){
    if(windows)ps('-ExecutionPolicy','Bypass','-File',vault,'remove',target);
  }
  if(priorKeychains){
    execFileSync('security',['list-keychains','-d','user','-s',...priorKeychains],{stdio:'ignore'});
    execFileSync('security',['delete-keychain',keychain],{stdio:'ignore'});
  }
  if(prior===null)await rm(config,{force:true});
  else await writeFile(config,prior);
  await rm(dir,{recursive:true,force:true});
}
