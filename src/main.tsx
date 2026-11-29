import {useEffect,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Capacitor,registerPlugin} from '@capacitor/core';
import {open} from '@tauri-apps/plugin-dialog';
import './ui/workspace.css';

type Folder = {path?: string; cancelled?: boolean};
const native = registerPlugin<{current():Promise<Folder>;choose():Promise<Folder>}>('WorkspaceFolder');
const android = Capacitor.getPlatform() === 'android';
function App() {
  const [path,setPath] = useState('');
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  useEffect(()=>{
    if (android) native.current().then(folder=>setPath(folder.path || '')).catch(()=>setError('Выберите папку заново'));
    else setPath(localStorage.getItem('workspace-folder') || '');
  },[]);
  async function choose() {
    setBusy(true);
    try {
      const selected = android ? (await native.choose()).path : await open({directory:true,multiple:false});
      if (selected) {
        if (!android) localStorage.setItem('workspace-folder',selected);
        setPath(selected);
        setError('');
      }
    } catch {setError('Не удалось открыть папку. Выберите доступную локальную папку.');}
    finally {setBusy(false);}
  }
  return <main><header>Tessera</header><section><h1>Рабочая папка</h1>
    {path && <p>{path}</p>}<button onClick={choose} disabled={busy}>{path?'Изменить папку':'Выбрать папку'}</button>
    {error && <p role="alert">{error}</p>}</section></main>;
}
createRoot(document.getElementById('root')!).render(<App/>);
