import {spawn,execFileSync} from 'node:child_process';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {connect} from 'node:net';
import {createMailboxCertificate} from './isolated-mailbox.mjs';
const dir=await mkdtemp(join(tmpdir(),'tessera-mail-'));
const jar=join(dir,'greenmail.jar');
let server;
try{
  const {cert,store}=createMailboxCertificate(dir);
  const response=await fetch('https://repo.maven.apache.org/maven2/com/icegreen/greenmail-standalone/2.1.15/greenmail-standalone-2.1.15.jar');
  if(!response.ok)throw Error('Test server download failed');
  await writeFile(jar,new Uint8Array(await response.arrayBuffer()));
  server=spawn('java',['-Dgreenmail.setup.test.all','-Dgreenmail.hostname=127.0.0.1','-Dgreenmail.users=sync:ci-password@localhost,session:ci-password@localhost,browser:ci-password@localhost','-Dgreenmail.tls.keystore.file='+store,'-Dgreenmail.tls.keystore.password=changeit','-jar',jar],{stdio:'inherit'});
  let ready=false;
  for(let n=0;n<60 && !ready;n++){
    await new Promise(resolve=>setTimeout(resolve,500));
    ready=await new Promise(resolve=>{const s=connect(3993,'127.0.0.1');s.on('connect',()=>{s.destroy();resolve(true)});s.on('error',()=>resolve(false));});
  }
  if(!ready)throw Error('Isolated mail server unavailable');
  const testOptions={stdio:'inherit',env:{...process.env,TESSERA_TEST_CA:cert}};
  execFileSync('cargo',['test','--manifest-path','src-tauri/Cargo.toml','--locked','--','--ignored','--test-threads=1'],testOptions);
  execFileSync(process.execPath,['tests/acceptance/sync.mjs'],testOptions);
}finally{
  if(server&&server.exitCode===null)await new Promise(resolve=>{server.once('exit',resolve);server.kill();});
  await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
