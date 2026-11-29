import {useState} from 'react';
import {Capacitor,registerPlugin} from '@capacitor/core';
import {invoke} from '@tauri-apps/api/core';
type App = {id:string;label:string};
const mobile=Capacitor.getPlatform()==='android';
const native=registerPlugin<{apps():Promise<{apps:App[]}>; launch(opts:{id:string}):Promise<void>; finish():Promise<void>}>('WorkspaceFolder');
export async function afterSync(received:number) {
  const id=localStorage.getItem('launch-app');
  if(received && id){
    if(mobile)await native.launch({id});else await invoke('workspace_launch');
  }
  if(localStorage.getItem('auto-close')==='yes'){
    if(mobile)await native.finish();else await invoke('workspace_finish');
  }
}
export function AfterSync(){
  const [id,setId]=useState(localStorage.getItem('launch-app')||'');
  const [apps,setApps]=useState<App[]>([]);
  const [err,setErr]=useState('');
  function select(value:string){localStorage.setItem('launch-app',value);setId(value);}
  async function choose(){
    try{if(mobile)setApps((await native.apps()).apps);
      else{const app=await invoke<string|null>('workspace_app_choose');if(app)select(app);}
    }catch{setErr('Не удалось выбрать приложение');}
  }
  return <div className="fields"><label>После получения изменений
    <button type="button" onClick={choose}>{id || 'Выбрать приложение'}</button></label>
    {apps.length>0&&<select value={id} onChange={e=>{select(e.target.value);setApps([]);}}>
      <option value="">Без запуска</option>{apps.map(app=><option key={app.id} value={app.id}>{app.label}</option>)}</select>}
    {id&&<button onClick={()=>select('')}>Отключить запуск</button>}
    <label className="toggle"><input type="checkbox" defaultChecked={localStorage.getItem('auto-close')==='yes'} onChange={e=>localStorage.setItem('auto-close',e.target.checked?'yes':'no')}/>Закрыть Tessera после успешного обмена</label>
    {err&&<p>{err}</p>}</div>;
}
