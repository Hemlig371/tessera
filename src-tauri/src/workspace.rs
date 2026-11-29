use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json,Value};
use sha2::{Digest,Sha256};
use std::{fs,io::Write,path::{Path,PathBuf}};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

fn failure(_: impl std::fmt::Display)->String {"workspaceUnavailable".into()}
fn config(app:&tauri::AppHandle)->Result<PathBuf,String>{
    Ok(app.path().app_data_dir().map_err(failure)?.join("workspace.path"))
}
#[tauri::command]
pub async fn workspace_choose(app:tauri::AppHandle)->Result<Option<String>,String>{
    let selected=app.dialog().file().blocking_pick_folder();
    let Some(file)=selected else{return Ok(None)};
    let path=file.into_path().map_err(failure)?.canonicalize().map_err(failure)?;
    let cfg=config(&app)?;
    fs::create_dir_all(cfg.parent().ok_or("workspaceUnavailable")?).map_err(failure)?;
    let name=path.to_str().ok_or("unsupportedPath")?.to_owned();
    fs::write(cfg,name.as_bytes()).map_err(failure)?;
    Ok(Some(name))
}
fn root(app:&tauri::AppHandle)->Result<PathBuf,String>{
    let p=PathBuf::from(fs::read_to_string(config(app)?).map_err(failure)?);
    if !p.is_dir(){return Err("workspaceUnavailable".into())}
    Ok(p)
}
fn child(base:&Path,relative:&str)->Result<PathBuf,String>{
    let mut path=base.to_owned();
    for name in relative.split('/') {
        if name.is_empty() || name=="." || name==".." || name.contains(['\\',':','\0']) {return Err("unsupportedPath".into())}
        path.push(name);
        match fs::symlink_metadata(&path) {
            Ok(m) if m.file_type().is_symlink()=>return Err("unsupportedPath".into()),
            Ok(_) => {if !path.canonicalize().map_err(failure)?.starts_with(base){return Err("unsupportedPath".into())}},
            Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},
            Err(e)=>return Err(failure(e))
        }
    }
    Ok(path)
}
fn walk(base:&Path,dir:&Path,out:&mut Vec<Value>)->Result<(),String>{
    for item in fs::read_dir(dir).map_err(failure)?{
        let p=item.map_err(failure)?.path();
        let m=fs::symlink_metadata(&p).map_err(failure)?;
        if m.file_type().is_symlink(){return Err("unsupportedPath".into())}
        let relative=p.strip_prefix(base).map_err(failure)?.to_str().ok_or("unsupportedPath")?.replace('\\',"/");
        child(base,&relative)?;
        let ms=m.modified().map_err(failure)?.duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        out.push(json!({"path":relative,"dir":m.is_dir(),"size":m.len(),"time":ms}));
        if m.is_dir(){walk(base,&p,out)?}
    }
    Ok(())
}
const LIMIT:u64=64*1024*1024;
fn read(p:&Path)->Result<Vec<u8>,String>{
    use std::io::Read;
    let mut data=Vec::new();
    fs::File::open(p).map_err(failure)?.take(LIMIT+1).read_to_end(&mut data).map_err(failure)?;
    if data.len() as u64>LIMIT{return Err("sizeLimit".into())} Ok(data)
}
fn check(p:&Path,expected:Option<&str>)->Result<(),String>{
    if !p.try_exists().map_err(failure)? && expected.is_none(){return Ok(())}
    let hash=format!("{:x}",Sha256::digest(read(p)?));
    if Some(hash.as_str())!=expected{return Err("workspaceChanged".into())} Ok(())
}
#[tauri::command]
pub async fn workspace_io(app:tauri::AppHandle,op:String,path:String,data:Option<String>,expected:Option<String>)->Result<Value,String>{
    tauri::async_runtime::spawn_blocking(move||{
        let base=root(&app)?;
        if op=="current"{return Ok(json!(base))}
        if op=="list"{let mut out=Vec::new();walk(&base,&base,&mut out)?;return Ok(json!(out))}
        let p=child(&base,&path)?;
        match op.as_str(){
            "read"=>Ok(json!(STANDARD.encode(read(&p)?))),
            "mkdir"=>{fs::create_dir_all(p).map_err(failure)?;Ok(Value::Null)},
            "remove"=>{check(&p,expected.as_deref())?;fs::remove_file(p).map_err(failure)?;Ok(Value::Null)},
            "write"=>{
                let raw=STANDARD.decode(data.ok_or("invalidData")?).map_err(failure)?;
                if raw.len() as u64>LIMIT{return Err("sizeLimit".into())}
                let dir=p.parent().ok_or("unsupportedPath")?;
                fs::create_dir_all(dir).map_err(failure)?;
                let mut stage=tempfile::NamedTempFile::new_in(dir).map_err(failure)?;
                stage.write_all(&raw).map_err(failure)?;stage.as_file().sync_all().map_err(failure)?;
                check(&p,expected.as_deref())?;
                if expected.is_none(){stage.persist_noclobber(&p).map_err(failure)?;}else{stage.persist(&p).map_err(failure)?;}
                Ok(Value::Null)
            },
            _=>Err("invalidOperation".into())
        }
    }).await.map_err(failure)?
}
