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

export function createMailboxCertificate(dir){
  const cert=join(dir,'cert.pem'), store=join(dir,'server.p12');
  const root=join(dir,'authority.p12'), csr=join(dir,'server.csr'), signed=join(dir,'server.pem');
  const names='SAN=dns:localhost,ip:127.0.0.1,dns:smtp.mail.ru,dns:imap.mail.ru';
  const keytool=(...args)=>execFileSync('keytool',[...args,'-storepass','changeit'],{stdio:'ignore'});
  if(process.platform==='win32'){
    // Use a directly trusted endpoint for the Windows curl fixture.
    keytool('-genkeypair','-alias','server','-dname','CN=localhost','-keyalg','RSA','-keystore',store,
      '-storetype','PKCS12','-ext',names,'-ext','BC=ca:true','-validity','2');
    keytool('-exportcert','-rfc','-keystore',store,'-alias','server','-file',cert);
    return {cert,store};
  }
  keytool('-genkeypair','-alias','authority','-dname','CN=Tessera CI test authority',
    '-keyalg','RSA','-keysize','2048','-keystore',root,'-storetype','PKCS12',
    '-ext','BC:critical=ca:true','-ext','KU:critical=keyCertSign,cRLSign','-validity','2');
  keytool('-exportcert','-rfc','-keystore',root,'-alias','authority','-file',cert);
  keytool('-genkeypair','-alias','server','-dname','CN=localhost','-keyalg','RSA','-keysize','2048',
    '-keystore',store,'-storetype','PKCS12','-validity','2');
  keytool('-certreq','-alias','server','-keystore',store,'-file',csr);
  keytool('-gencert','-rfc','-alias','authority','-keystore',root,'-infile',csr,'-outfile',signed,
    '-ext',names,'-ext','KU:critical=digitalSignature,keyEncipherment','-ext','EKU=serverAuth','-validity','2');
  keytool('-importcert','-noprompt','-keystore',store,'-alias','authority','-file',cert);
  keytool('-importcert','-noprompt','-keystore',store,'-alias','server','-file',signed);
  return {cert,store};
}

export async function startMailbox(dir,curlPath='curl'){
  const {cert,store}=createMailboxCertificate(dir);
  const jar=join(dir,'greenmail.jar');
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
