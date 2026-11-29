import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {createServer,connect} from 'node:net';
import {homedir,tmpdir} from 'node:os';
import {join,toNamespacedPath} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';

const windows=process.platform==='win32';
assert.ok(windows||process.platform==='darwin');
assert.equal(process.env.GITHUB_ACTIONS,'true');
const binary=process.argv[2];
assert.ok(binary);
const dir=await mkdtemp(join(tmpdir(),'tessera-installed-'));
const profile=join(windows?process.env.APPDATA:join(homedir(),'Library','Application Support'),'app.tessera.personal');
const curlPath=windows?join(process.env.SystemRoot,'System32','curl.exe'):'/usr/bin/curl';
const vault=fileURLToPath(new URL('./windows-vault.ps1',import.meta.url));
const ps=(...args)=>execFileSync('powershell.exe',['-NoProfile','-NonInteractive',...args],{stdio:'ignore',timeout:15000});
const config=join(profile,'workspace.path');
const prior=await readFile(config).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
const cert=join(dir,'cert.pem'), store=join(dir,'server.p12'), jar=join(dir,'greenmail.jar');
const address='installed@mail.ru', password='isolated-ci-password';
const targets=[];
const sockets=new Set();
let server,app,proxy,priorKeychains;
const keychain=join(dir,'tessera.keychain-db');
const tunnelCounts={smtp:0,imap:0};
let appStatus='';
const destinations=new Map([['smtp.mail.ru:465',3465],['imap.mail.ru:993',3993]]);
async function waitFor(predicate,label){
  for(let attempt=0;attempt<90;attempt++){
    if(await predicate())return;
    await delay(500);
  }
  throw Error(label);
}
async function stop(child){
  if(child&&child.exitCode===null&&child.signalCode===null){
    await new Promise(resolve=>{child.once('exit',resolve);child.kill('SIGKILL');});
  }
}
try{
  execFileSync('keytool',['-genkeypair','-alias','server','-dname','CN=localhost','-ext',
    'SAN=dns:localhost,dns:smtp.mail.ru,dns:imap.mail.ru','-keyalg','RSA','-storetype','PKCS12',
    '-keystore',store,'-storepass','changeit','-validity','2'],{stdio:'ignore'});
  execFileSync('keytool',['-exportcert','-rfc','-keystore',store,'-alias','server','-storepass','changeit','-file',cert],{stdio:'ignore'});
  const download=await fetch('https://repo.maven.apache.org/maven2/com/icegreen/greenmail-standalone/2.1.15/greenmail-standalone-2.1.15.jar');
  assert.ok(download.ok);
  await writeFile(jar,new Uint8Array(await download.arrayBuffer()));
  server=spawn('java',['-Dgreenmail.setup.test.all','-Dgreenmail.hostname=127.0.0.1',
    '-Dgreenmail.users.login=email','-Dgreenmail.users=installed:'+password+'@mail.ru',
    '-Dgreenmail.tls.keystore.file='+store,'-Dgreenmail.tls.keystore.password=changeit','-jar',jar],{stdio:'ignore'});
  await waitFor(()=>new Promise(resolve=>{
    const socket=connect(3993,'127.0.0.1');
    socket.once('connect',()=>{socket.destroy();resolve(true);});
    socket.once('error',()=>resolve(false));
  }),'Isolated IMAP unavailable');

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
      const upstream=connect(port,'127.0.0.1',()=>{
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
    ['group-key','tessera-workspace:1:'+randomBytes(32).toString('base64')],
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
  const data=randomBytes(614400);
  await writeFile(join(left,'fixture.bin'),data);
  await writeFile(config,toNamespacedPath(await realpath(left)));
  function launch(){
    appStatus='';
    const child=spawn(binary,['--sync'],{env,stdio:['ignore','ignore','pipe']});
    child.stderr.on('data',chunk=>{appStatus=(appStatus+chunk.toString('utf8')).slice(-1024);});
    return child;
  }
  app=launch();
  const mail=()=>execFileSync(curlPath,['--disable','--noproxy','*','--silent','--fail','--max-time','4',
    '--cacert',cert,'--user',address+':'+password,'--request','UID SEARCH HEADER X-Tessera-Wire 2','imaps://localhost:3993/INBOX'],{encoding:'utf8'});
  await waitFor(()=>/\* SEARCH \d/.test(mail()),'Packaged desktop app did not deliver mail');
  await stop(app);
  await writeFile(config,toNamespacedPath(await realpath(right)));
  app=launch();
  await waitFor(async()=>{
    const actual=await readFile(join(right,'fixture.bin')).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    return actual?.equals(data);
  },'Packaged desktop app did not restore the exact file');
  console.log('Packaged desktop app passed a binary round trip through isolated SMTPS and IMAPS.');
}catch(error){
  const status=appStatus.split(/\r?\n/).filter(line=>/^(Tessera: sync (?:frontend connected|settings loaded)|Почта приняла:|Обмен не завершён|Сначала настройте|Не удалось)/.test(line));
  console.error('Installed-app diagnosis', {tunnelCounts,exitCode:app?.exitCode,status});
  throw error;
}finally{
  await stop(app);
  for(const socket of sockets)socket.destroy();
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
