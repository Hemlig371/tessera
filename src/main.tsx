import {useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {b64} from './core/folder-sync';
import {mailAccount} from './core/mail-account';
import {parseSyncInvitation} from './core/sync-pairing';
import {chooseFolder,currentFolder,finishWorkspace} from './platform/folder-files';
import {syncSecretStore} from './platform/sync-secrets';
import {checkLocalWorkspace,synchronize} from './platform/workspace-cycle';
import './ui/workspace.css';

function App(){
  const [folder,setFolder]=useState(''),[address,setAddress]=useState(''),[password,setPassword]=useState('');
  const [key,setKey]=useState(''),[show,setShow]=useState(false),[settings,setSettings]=useState(true);
  const [limit,setLimit]=useState(Number(localStorage.getItem('limit')||16));
  const [status,setStatus]=useState(''),[busy,setBusy]=useState(false),[ready,setReady]=useState(false);
  const [localStatus,setLocalStatus]=useState('');
  useEffect(()=>{(async()=>{
    try{
      setFolder(await currentFolder().catch(()=>null)||'');
      const secure=syncSecretStore(), saved=await secure.load('mail-credentials');
      const invitation=await secure.load('group-key');
      if(saved){const a=JSON.parse(saved);setAddress(a.address);setPassword(a.password);}
      if(invitation)setKey(invitation);
      setSettings(!(saved && invitation));
    }catch{setStatus('Не удалось прочитать настройки устройства');}
    finally{setReady(true);}
  })();},[]);
  useEffect(()=>{
    if(!ready||!folder||!address||!key||settings||busy||status)return;
    const controller=new AbortController();
    setLocalStatus('Проверка локальной папки');
    checkLocalWorkspace(folder,address,key,limit*1024*1024,controller.signal).then(changed=>{
      if(!controller.signal.aborted)setLocalStatus(changed?'Есть локальные изменения':'Локальных изменений нет');
    }).catch(()=>{
      if(!controller.signal.aborted)setLocalStatus('Не удалось проверить локальную папку');
    });
    return ()=>controller.abort();
  },[ready,folder,address,key,limit,settings,busy,status]);
  async function run(full:boolean){
    if(busy||!folder)return;
    setBusy(true);
    try{
      mailAccount(address,password);parseSyncInvitation(key);
      if(!Number.isInteger(limit)||limit<1||limit>64)throw Error('limit');
      const secure=syncSecretStore();
      await secure.store('mail-credentials',JSON.stringify({address,password}));await secure.store('group-key',key);
      localStorage.setItem('limit',String(limit));setSettings(false);setShow(false);setStatus('Проверка рабочей папки');
      const result=await synchronize(folder,address,password,key,limit*1024*1024,full,setStatus);
      const summary=['Почта приняла: '+result.sent,'Обновлено: '+result.updated,'Удалено: '+result.removed,'Конфликтов: '+result.conflict];
      if(result.skipped)summary.push('Пропущено: '+result.skipped);
      if(result.pending)summary.push('Не все части получены: '+result.pending);
      if(result.deferred)summary.push('Отложено удалений: '+result.deferred);
      setStatus(summary.join(' · '));
      if(!result.skipped && !result.conflict && !result.pending && !result.deferred && localStorage.getItem('auto-close')==='yes'){
        await finishWorkspace().catch(()=>setStatus('Обмен завершён. Не удалось закрыть Tessera.'));
      }
    }catch(error){
      const code=typeof error==='string'?error:error instanceof Error?error.message:'';
      if(code==='mailboxFull')setStatus('Почтовый ящик переполнен. Освободите место и повторите синхронизацию.');
      else if(code==='mailSizeRejected')setStatus('Письмо превышает допустимый размер.');
      else if(code==='mailStorageOrSizeRejected')setStatus('Почтовый сервер отклонил письмо. Проверьте квоту ящика и ограничение размера письма.');
      else setStatus('Обмен не завершён. Проверьте доступ к папке, ключ и настройки почты.');
    }
    finally{setBusy(false);}
  }
  return <main><header>Tessera</header><fieldset disabled={busy||!ready}><section><h1>Рабочая папка</h1>
    {folder && <p>{folder}</p>}<button onClick={async()=>{try {const p=await chooseFolder();if(p){setFolder(p);setStatus('');}}catch{setStatus('Папка недоступна');}}}>{folder?'Изменить папку':'Выбрать папку'}</button></section>
    <section><button onClick={()=>setSettings(!settings)}>Подключение</button>{settings&&<div className="fields">
    <label>Почтовый адрес<input type="email" value={address} onChange={e=>setAddress(e.target.value)}/></label>
    <label>Пароль приложения<input type="password" value={password} onChange={e=>setPassword(e.target.value)}/></label>
    <label>Ключ пространства<input type={show?'text':'password'} value={key} onChange={e=>setKey(e.target.value)}/></label>
    <div>{!key&&<button onClick={()=>{setKey('tessera-workspace:1:'+b64(crypto.getRandomValues(new Uint8Array(32))));setShow(true);}}>Создать ключ</button>}
    {key&&<button onClick={()=>setShow(!show)}>{show?'Скрыть ключ':'Показать ключ'}</button>}</div>
    <label>Лимит файла, МиБ<input type="number" min="1" max="64" value={limit} onChange={e=>setLimit(Number(e.target.value))}/></label>
    <label className="toggle"><input type="checkbox" defaultChecked={localStorage.getItem('auto-close')==='yes'} onChange={e=>localStorage.setItem('auto-close',e.target.checked?'yes':'no')}/>Закрыть Tessera после успешного обмена</label>
    <button disabled={!folder||!key||!password||!address} onClick={()=>run(true)}>Отправить полный снимок</button></div>}</section>
    <button className="sync" disabled={!folder||!key||!password||!address} onClick={()=>run(false)}>Синхронизировать</button>
    </fieldset><p role="status">{status||localStatus}</p></main>;
}
createRoot(document.getElementById('root')!).render(<App/>);
