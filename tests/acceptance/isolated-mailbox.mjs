import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createCipheriv,createHash} from 'node:crypto';
import {mkdir,readdir,writeFile} from 'node:fs/promises';
import {connect} from 'node:net';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

export const address='installed@mail.ru', password='isolated-ci-password';
const fixtureKey=createHash('sha256').update('Tessera CI-only exchange fixture').digest();
export const invitation='tessera-workspace:1:'+fixtureKey.toString('base64');
export function fixture(direction){
  const cipher=createCipheriv('aes-256-ctr',fixtureKey,Buffer.alloc(16,direction));
  return Buffer.concat([cipher.update(Buffer.alloc(614400)),cipher.final()]);
}

export async function waitFor(predicate,label,attempts=90){
  for(let attempt=0;attempt<attempts;attempt++){
    if(await predicate())return;
    await delay(500);
  }
  throw Error(label);
}

export async function stop(child){
  if(child&&child.exitCode===null&&child.signalCode===null){
    await new Promise(resolve=>{child.once('exit',resolve);child.kill('SIGKILL');});
  }
}

export async function startMailbox(dir,curlPath='curl'){
  const cert=join(dir,'cert.pem'),store=join(dir,'server.p12'),jar=join(dir,'greenmail.jar');
  execFileSync('keytool',['-genkeypair','-alias','server','-dname','CN=localhost','-ext',
    'SAN=dns:localhost,dns:smtp.mail.ru,dns:imap.mail.ru','-ext','bc=ca:true',
    '-keyalg','RSA','-storetype','PKCS12','-keystore',store,'-storepass','changeit','-validity','2'],{stdio:'ignore'});
  execFileSync('keytool',['-exportcert','-rfc','-keystore',store,'-alias','server','-storepass','changeit','-file',cert],{stdio:'ignore'});
  const download=await fetch('https://repo.maven.apache.org/maven2/com/icegreen/greenmail-standalone/2.1.15/greenmail-standalone-2.1.15.jar');
  assert.ok(download.ok);
  await writeFile(jar,new Uint8Array(await download.arrayBuffer()));
  const server=spawn('java',['-Dgreenmail.setup.test.all','-Dgreenmail.hostname=127.0.0.1',
    '-Dgreenmail.users.login=email','-Dgreenmail.users=installed:'+password+'@mail.ru',
    '-Dgreenmail.tls.keystore.file='+store,'-Dgreenmail.tls.keystore.password=changeit','-jar',jar],{stdio:'ignore'});
  try{
    await waitFor(()=>new Promise(resolve=>{
      const socket=connect(3993,'127.0.0.1');
      socket.once('connect',()=>{socket.destroy();resolve(true);});
      socket.once('error',()=>resolve(false));
    }),'Isolated IMAP unavailable');
  }catch(error){await stop(server);throw error;}
  const inbox='imaps://localhost:3993/INBOX';
  const curl=(...args)=>execFileSync(curlPath,['--disable','--noproxy','*','--silent','--fail','--max-time','10',
    '--cacert',cert,'--user',address+':'+password,...args],{maxBuffer:8*1024*1024});
  return {
    cert,server,
    uids(){
      const result=curl('--request','UID SEARCH HEADER X-Tessera-Wire 2',inbox).toString('ascii');
      const search=/^\* SEARCH(?: ([\d ]+))?\r?$/m.exec(result);
      assert.ok(search,'Missing IMAP search response');
      return search[1]?.trim().split(/ +/)??[];
    },
    async exportMessages(output,uids){
      assert.ok(uids.length,'No messages to transfer');
      await mkdir(output,{recursive:true});
      for(const uid of uids){
        const message=curl(inbox+'/;UID='+uid);
        assert.match(message.toString('ascii',0,1024),/^X-Tessera-Wire: 2\r?$/m);
        await writeFile(join(output,uid+'.eml'),message);
      }
    },
    async importMessages(input){
      const messages=(await readdir(input)).filter(name=>/^\d+\.eml$/.test(name)).sort((a,b)=>parseInt(a)-parseInt(b));
      assert.ok(messages.length,'No transferred test messages');
      for(const name of messages)curl('--upload-file',join(input,name),inbox);
      assert.equal(this.uids().length,messages.length);
    },
  };
}
