import {useEffect,useEffectEvent,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {b64} from './core/folder-sync';
import {mailAccount} from './core/mail-account';
import {parseSyncInvitation} from './core/sync-pairing';
import {chooseFolder,currentFolder,finishWorkspace,withWorkspaceLock} from './platform/folder-files';
import {syncSecretStore} from './platform/sync-secrets';
import {hideQuietWindow,listenForSync,quietLaunch,reportSync} from './platform/sync-launch';
import {checkLocalWorkspace,synchronize} from './platform/workspace-cycle';
import './ui/workspace.css';

function App(){
  const [folder,setFolder]=useState(''),[address,setAddress]=useState(''),[password,setPassword]=useState('');
  const [key,setKey]=useState(''),[show,setShow]=useState(false),[settings,setSettings]=useState(true);
  const [limit,setLimit]=useState(Number(localStorage.getItem('limit')||16));
  const [status,setStatus]=useState(''),[busy,setBusy]=useState(false),[ready,setReady]=useState(false);
  const [localStatus,setLocalStatus]=useState('');
  const [quiet,setQuiet]=useState(false);
  const running=useRef(false);
  const started=useRef(false);
  useEffect(()=>{(async()=>{
    try{
      setQuiet(await quietLaunch().catch(()=>false));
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
    if(!ready||!folder||!address||!key||settings||busy||status||quiet)return;
    const controller=new AbortController();
    checkLocalWorkspace(folder,address,key,limit*1024*1024,controller.signal).then(changed=>{
      if(!controller.signal.aborted)setLocalStatus(changed?'Есть локальные изменения':'Локальных изменений нет');
    }).catch(()=>{
      if(!controller.signal.aborted)setLocalStatus('Не удалось проверить локальную папку');
    });
    return ()=>controller.abort();
  },[ready,folder,address,key,limit,settings,busy,status,quiet]);
  const runRequested=useEffectEvent(()=>{
    if(!ready)return;
    if(folder&&address&&password&&key){
      if(quiet)void hideQuietWindow().catch(()=>{}).then(()=>run(false,true));
      else void run(false,true);
    }
    else void presentReport('Сначала настройте рабочую папку, почту и ключ.');
  });
  useEffect(()=>{
    if(!ready)return;
    if(quiet&&!started.current){
      started.current=true;
      runRequested();
    }
    let active=true;
    const stop=listenForSync(()=>{if(active)runRequested();}).catch(()=>undefined);
    return ()=>{active=false;void stop.then(unlisten=>unlisten?.());};
  },[ready,quiet]);
  async function presentReport(message:string){
    setStatus(message);
    await reportSync(message).catch(()=>{});
  }
  async function run(full:boolean,notify=false){
    if(running.current||!folder)return;
    running.current=true;
    setBusy(true);
    let message:string;
    let close=false;
    try{
      mailAccount(address,password);parseSyncInvitation(key);
      if(!Number.isInteger(limit)||limit<1||limit>64)throw Error('limit');
      const result=await withWorkspaceLock(async()=>{
        if(await currentFolder()!==folder)throw Error('workspaceChanged');
        const secure=syncSecretStore();
        await secure.store('mail-credentials',JSON.stringify({address,password}));await secure.store('group-key',key);
        localStorage.setItem('limit',String(limit));setSettings(false);setShow(false);setStatus('Проверка рабочей папки');
        return synchronize(folder,address,password,key,limit*1024*1024,full,setStatus);
      });
      const summary=['Почта приняла: '+result.sent,'Обновлено: '+result.updated,'Удалено: '+result.removed,'Конфликтов: '+result.conflict];
      if(result.skipped)summary.push('Пропущено: '+result.skipped);
      if(result.pending)summary.push('Не все части получены: '+result.pending);
      if(result.deferred)summary.push('Отложено удалений: '+result.deferred);
      if(result.waiting)summary.push('Отложено изменений: '+result.waiting);
      message=summary.join(' · ');
      close=!result.skipped && !result.conflict && !result.pending && !result.deferred && !result.waiting&&localStorage.getItem('auto-close')==='yes';
    }catch(error){
      const code=typeof error==='string'?error:error instanceof Error?error.message:'';
      if(code==='mailboxFull')message='Почтовый ящик переполнен. Освободите место и повторите синхронизацию.';
      else if(code==='syncInProgress')message='Синхронизация уже идёт.';
      else if(code==='mailSizeRejected')message='Письмо превышает допустимый размер.';
      else if(code==='mailStorageOrSizeRejected')message='Почтовый сервер отклонил письмо. Проверьте квоту ящика и ограничение размера письма.';
      else if(code==='smtpAuthenticationFailed'||code==='imapAuthenticationFailed'){
        setSettings(true);
        message=code==='smtpAuthenticationFailed'
          ?'Почтовый сервер отклонил вход для отправки (SMTP). Проверьте адрес, пароль приложения и доступ почтовых клиентов.'
          :'Почтовый сервер отклонил вход для получения (IMAP). Проверьте адрес, пароль приложения и доступ по IMAP.';
      }
      else if(code==='mailConnectionFailed')message='Не удалось подключиться к почтовому серверу. Проверьте интернет и настройки сети.';
      else if(code==='mailTimeout')message='Почтовый сервер не ответил вовремя. Повторите обмен.';
      else if(code==='mailTlsFailed')message='Не удалось установить защищённое соединение с почтовым сервером. Проверьте дату и время системы.';
      else if(code==='mailClientUnavailable')message='Не удалось запустить системный почтовый транспорт.';
      else if(code==='smtpSendFailed')message='Не удалось отправить письмо через SMTP. Проверьте, разрешена ли отправка из почтовых программ.';
      else if(code==='imapMailboxFailed')message='IMAP: не удалось открыть папку «Входящие» или получить её состояние.';
      else if(code==='imapSearchFailed')message='IMAP: не удалось найти письма синхронизации во «Входящих».';
      else if(code==='imapFetchFailed')message='IMAP: не удалось загрузить письмо синхронизации.';
      else if(code==='invalidMailAddress')message='Проверьте формат почтового адреса.';
      else if(code==='unsupportedMailDomain')message='Этот почтовый домен не поддерживается. Используйте mail.ru, list.ru, yandex.ru или gmail.com.';
      else if(code==='invalidMailPassword')message='Проверьте пароль приложения для почты.';
      else if(code==='invalidSyncInvitation')message='Проверьте ключ пространства.';
      else message='Обмен не завершён. Проверьте доступ к папке, ключ и настройки почты.';
    }
    try{
      if(notify)await presentReport(message);
      else{
        setStatus(message);
        if(close)await finishWorkspace().catch(()=>setStatus('Обмен завершён. Не удалось закрыть Tessera.'));
      }
    }finally{
      running.current=false;
      setBusy(false);
    }
  }
  const localSummary=ready&&folder&&address&&key&&!settings&&!quiet
    ?localStatus||'Проверка локальной папки'
    :'';
  return <main><header>Tessera</header><fieldset disabled={busy||!ready}><section><h1>Рабочая папка</h1>
    {folder && <p>{folder}</p>}<button onClick={async()=>{try {const p=await withWorkspaceLock(chooseFolder);if(p){setFolder(p);setStatus('');}}catch(error){setStatus(error instanceof Error&&error.message==='syncInProgress'?'Синхронизация уже идёт.':'Папка недоступна');}}}>{folder?'Изменить папку':'Выбрать папку'}</button></section>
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
    </fieldset><p role="status">{status||localSummary}</p></main>;
}
createRoot(document.getElementById('root')!).render(<App/>);
