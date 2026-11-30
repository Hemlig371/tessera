import {execFileSync} from 'node:child_process';
import {writeFile,unlink} from 'node:fs/promises';
import {join} from 'node:path';
export function tlsMail(dir,certificate) {
  const run=(url,...args)=>execFileSync('curl',['--noproxy','*','--silent','--show-error','--fail','--cacert',certificate,'--user','browser:ci-password',url,...args],{encoding:'utf8',maxBuffer:6*1024*1024});
  const inbox='imaps://localhost:3993/INBOX';
  return {
    async send(args){
      const lines=args.payload.match(/.{1,76}/g);
      const body=['From: browser@localhost','To: browser@localhost','Subject: Sync data','Content-Transfer-Encoding: base64',
        'X-Tessera-Wire: 2','X-Tessera-Source: '+args.source,'',...lines,''].join('\r\n');
      const path=join(dir,'outgoing.eml');
      await writeFile(path,body);
      try{run('smtps://localhost:3465','--mail-from','browser@localhost','--mail-rcpt','browser@localhost','--upload-file',path);}
      finally{await unlink(path);}
    },
    fetch(after,cutoff){
      const status=run(inbox,'--request','STATUS INBOX (UIDVALIDITY UIDNEXT)');
      const end=Math.min(Number(/UIDNEXT (\d+)/i.exec(status)[1])-1,cutoff);
      const validity=/UIDVALIDITY (\d+)/i.exec(status)[1];
      const search=end>after?run(inbox,'--request','UID SEARCH UID '+(after+1)+':'+end+' HEADER X-Tessera-Wire 2'):'';
      const ids=(/\* SEARCH ([\d ]+)/.exec(search)?.[1]||'').trim().split(/\s+/).filter(Boolean).map(Number);
      const messages=ids.map(uid=>{
        const raw=run(inbox+'/;UID='+uid);
        return {uid,source:/^X-Tessera-Source: ([^\r\n]+)/im.exec(raw)[1],payload:raw.split(/\r?\n\r?\n/)[1].replace(/\s/g,'')};
      });
      return {uidValidity:validity,lastFetchedUid:String(Math.max(after,end)),messages};
    }
  };
}
