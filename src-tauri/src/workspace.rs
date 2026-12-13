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
    if !fs::symlink_metadata(&p).map_err(failure)?.is_dir() || p.canonicalize().map_err(failure)?!=p{
        return Err("workspaceUnavailable".into());
    }
    Ok(p)
}
fn internal_name(name:&str)->bool{
    let name=name.to_ascii_lowercase();
    name==".tessera-trash" || name.starts_with(".tessera-recovery-") || name.starts_with(".tessera-stage-")
}
fn portable_name(name:&str)->bool{
    if name.is_empty() || name.ends_with(['.',' ']) || name.contains(['\\',':','<','>','"','|','?','*'])
        || name.chars().any(char::is_control){return false;}
    let stem=name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    if matches!(stem.as_str(),"CON"|"PRN"|"AUX"|"NUL"|"CONIN$"|"CONOUT$"){return false;}
    !["COM","LPT"].iter().any(|prefix|stem.strip_prefix(*prefix)
        .is_some_and(|suffix|matches!(suffix,"1"|"2"|"3"|"4"|"5"|"6"|"7"|"8"|"9"|"¹"|"²"|"³")))
}
fn child(base:&Path,relative:&str)->Result<PathBuf,String>{
    let mut path=base.to_owned();
    for name in relative.split('/') {
        if !portable_name(name) || internal_name(name) {return Err("unsupportedPath".into())}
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
fn recover_directory(dir:&Path)->Result<(),String>{
    for item in fs::read_dir(dir).map_err(failure)?{
        let item=item.map_err(failure)?;
        if item.file_name().to_string_lossy().starts_with(".tessera-recovery-") && item.file_type().map_err(failure)?.is_dir(){
            recover_archive(dir,&item.path())?;
        }
    }
    Ok(())
}
fn walk(base:&Path,dir:&Path,out:&mut Vec<Value>,excluded:&regex::RegexSet,recurse:bool)->Result<(),String>{
    recover_directory(dir)?;
    for item in fs::read_dir(dir).map_err(failure)?{
        let p=item.map_err(failure)?.path();
        if p.file_name().is_some_and(|name|internal_name(&name.to_string_lossy())){continue}
        let relative=p.strip_prefix(base).map_err(failure)?.iter()
            .map(|part|part.to_str().ok_or("unsupportedPath")).collect::<Result<Vec<_>,_>>()?.join("/");
        if excluded.is_match(&relative){continue}
        let m=fs::symlink_metadata(&p).map_err(failure)?;
        if m.file_type().is_symlink(){return Err("unsupportedPath".into())}
        // Keep unsupported local entries in the listing so an old journal never treats them as deleted.
        if relative.split('/').all(portable_name){child(base,&relative)?;}
        let ms=m.modified().map_err(failure)?.duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        out.push(json!({"path":relative,"dir":m.is_dir(),"size":m.len(),"time":ms}));
        if recurse&&m.is_dir(){walk(base,&p,out,excluded,true)?}
    }
    Ok(())
}
const LIMIT:u64=64*1024*1024;
fn read(p:&Path)->Result<Vec<u8>,String>{
    use std::io::Read;
    if !fs::symlink_metadata(p).map_err(failure)?.is_file(){return Err("unsupportedPath".into());}
    let mut data=Vec::new();
    fs::File::open(p).map_err(failure)?.take(LIMIT+1).read_to_end(&mut data).map_err(failure)?;
    if data.len() as u64>LIMIT{return Err("sizeLimit".into())} Ok(data)
}
fn scan_hash(path:&Path,limit:u64)->Result<Option<String>,String>{
    use std::io::Read;
    if !fs::symlink_metadata(path).map_err(failure)?.is_file(){return Err("unsupportedPath".into());}
    let mut input=fs::File::open(path).map_err(failure)?.take(LIMIT+1);
    let mut sha=Sha256::new();
    let mut buffer=[0;65536];
    let mut size=0;
    loop{
        let read=match input.read(&mut buffer){
            Err(e) if e.kind()==std::io::ErrorKind::Interrupted=>continue,
            result=>result.map_err(failure)?,
        };
        if read==0{break;}
        size+=read as u64;
        if size>LIMIT{return Err("sizeLimit".into());}
        sha.update(&buffer[..read]);
    }
    Ok((size<=limit).then(||format!("{:x}",sha.finalize())))
}
fn check(p:&Path,expected:Option<&str>)->Result<(),String>{
    if !p.try_exists().map_err(failure)? && expected.is_none(){return Ok(())}
    let hash=scan_hash(p,LIMIT)?.ok_or("sizeLimit")?;
    if Some(hash.as_str())!=expected{return Err("workspaceChanged".into())} Ok(())
}
fn require_empty_workspace_dir(path:&Path)->Result<(),String>{
    for entry in fs::read_dir(path).map_err(failure)?{
        if !internal_name(&entry.map_err(failure)?.file_name().to_string_lossy()){
            return Err("workspaceChanged".into());
        }
    }
    Ok(())
}
fn recover_archive(parent:&Path,archive:&Path)->Result<(),String>{
    let marker=archive.join("pending");
    if !marker.try_exists().map_err(failure)?{return Ok(())}
    let contents=archive.join("contents");
    if fs::symlink_metadata(&contents).map_err(failure)?.file_type().is_symlink(){
        return Err("workspaceUnavailable".into());
    }
    for entry in fs::read_dir(contents).map_err(failure)?{
        let entry=entry.map_err(failure)?;
        let target=parent.join(entry.file_name());
        match fs::symlink_metadata(&target){
            Ok(_)=>continue,
            Err(error) if error.kind()==std::io::ErrorKind::NotFound=>{},
            Err(error)=>return Err(failure(error)),
        }
        let kind=entry.file_type().map_err(failure)?;
        if kind.is_dir(){
            fs::rename(entry.path(),target).map_err(failure)?;
        }else if kind.is_file(){
            fs::hard_link(entry.path(),target).map_err(failure)?;
            fs::remove_file(entry.path()).map_err(failure)?;
        }else{
            return Err("workspaceUnavailable".into());
        }
    }
    fs::remove_file(marker).map_err(failure)
}
fn archive_to_trash(base:&Path,archive:&Path,saved:&Path)->Result<(),String>{
    let trash=base.join(".tessera-trash");
    match fs::create_dir(&trash){
        Ok(())=>{},
        Err(e) if e.kind()==std::io::ErrorKind::AlreadyExists=>{},
        Err(e)=>return Err(failure(e)),
    }
    if !fs::symlink_metadata(&trash).map_err(failure)?.file_type().is_dir() ||
        !trash.canonicalize().map_err(failure)?.starts_with(base){
        return Err("workspaceUnavailable".into());
    }
    let name=saved.file_name().and_then(|n|n.to_str()).ok_or("unsupportedPath")?;
    let timestamp=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis();
    let id=archive.file_name().and_then(|n|n.to_str()).and_then(|n|n.strip_prefix(".tessera-recovery-")).ok_or("unsupportedPath")?;
    let (stem,ext)=if let Some((stem,ext))=name.rsplit_once('.') {
        if !stem.is_empty() && ext.chars().count()<=16 {(stem,format!(".{ext}"))}else{(name,String::new())}
    }else{(name,String::new())};
    let short=stem.chars().take(32).collect::<String>();
    let target=trash.join(format!("{short}_{timestamp}_{id}{ext}"));
    let kind=fs::symlink_metadata(saved).map_err(failure)?.file_type();
    if kind.is_file(){
        // Link without clobbering and keep the original inode for open editor handles.
        fs::hard_link(saved,&target).map_err(failure)?;
        fs::remove_file(saved).map_err(failure)?;
    }else if kind.is_dir(){
        if fs::symlink_metadata(&target).is_ok(){return Err("workspaceUnavailable".into())}
        fs::rename(saved,target).map_err(failure)?;
    }else{return Err("workspaceUnavailable".into())}
    fs::remove_dir(archive.join("contents")).map_err(failure)?;
    fs::remove_dir(archive).map_err(failure)
}
fn retain_before_change(base:&Path,path:&Path,discard_if_unchanged:Option<&str>,validate:impl FnOnce(&Path)->Result<(),String>,
    change:impl FnOnce()->Result<(),String>)->Result<(),String>{
    let parent=path.parent().ok_or("unsupportedPath")?;
    let name=path.file_name().ok_or("unsupportedPath")?;
    let archive=tempfile::Builder::new().prefix(".tessera-recovery-").tempdir_in(parent).map_err(failure)?;
    let contents=archive.path().join("contents");
    fs::create_dir(&contents).map_err(failure)?;
    let marker=archive.path().join("pending");
    fs::File::create(&marker).map_err(failure)?.sync_all().map_err(failure)?;
    let archive=archive.keep();
    let saved=contents.join(name);
    fs::rename(path,&saved).map_err(failure)?;
    // The preimage is already hashed by validate. Only rehash if the
    // metadata changed during installation or timestamps are unavailable.
    let stamp=||{
        let m=fs::symlink_metadata(&saved).ok()?;
        if !m.is_file(){return None;}
        Some((m.len(),m.modified().ok()?))
    };
    let before=discard_if_unchanged.and_then(|_|stamp());
    let outcome=validate(&saved).and_then(|()|change());
    if outcome.is_ok(){
        fs::remove_file(marker).map_err(failure)?;
        if discard_if_unchanged.is_some() &&
            ((before.is_some() && before==stamp()) || check(&saved,discard_if_unchanged).is_ok()){
            fs::remove_file(&saved).map_err(failure)?;
            fs::remove_dir(&contents).map_err(failure)?;
            return fs::remove_dir(&archive).map_err(failure);
        }
        // The operation has committed. If archiving fails, retain the local recovery copy.
        let _=archive_to_trash(base,&archive,&saved);
    }else{
        recover_archive(parent,&archive)?;
    }
    outcome
}
#[tauri::command]
pub async fn workspace_io(app:tauri::AppHandle,op:String,path:String,data:Option<String>,expected:Option<String>)->Result<Value,String>{
    tauri::async_runtime::spawn_blocking(move||{
        let base=root(&app)?;
        if op=="current"{return Ok(json!(base))}
        if op=="list"{
            let patterns:Vec<String>=data.as_deref().map(serde_json::from_str).transpose().map_err(failure)?.unwrap_or_default();
            let excluded=regex::RegexSet::new(patterns).map_err(failure)?;
            let mut out=Vec::new();
            let dir=if path.is_empty(){base.clone()}else{child(&base,&path)?};
            walk(&base,&dir,&mut out,&excluded,path.is_empty())?;
            return Ok(json!(out));
        }
        if op=="hashes"{
            let request:Value=serde_json::from_str(data.as_deref().ok_or("invalidData")?).map_err(failure)?;
            let paths=request["paths"].as_array().filter(|paths|paths.len()<=32).ok_or("invalidData")?;
            let limit=request["limit"].as_u64().filter(|limit|*limit<=LIMIT).ok_or("invalidData")?;
            let mut hashes=Vec::with_capacity(paths.len());
            for path in paths{
                hashes.push(scan_hash(&child(&base,path.as_str().ok_or("invalidData")?)?,limit)?);
            }
            return Ok(json!(hashes));
        }
        if op=="recoverParent"{
            let target=child(&base,&path)?;
            let parent=target.parent().ok_or("unsupportedPath")?;
            if parent.try_exists().map_err(failure)?{recover_directory(parent)?;}
            return Ok(Value::Null);
        }
        if op=="kind"&&path==".tesseraignore"{recover_directory(&base)?;}
        let p=if let Some(name)=path.strip_prefix(".tessera-trash/"){
            if name.contains('/') || !name.contains(" (conflict ") ||
                !matches!(op.as_str(),"kind"|"read"|"write"|"conflictHash") || expected.is_some(){
                return Err("unsupportedPath".into());
            }
            let trash=base.join(".tessera-trash");
            if op=="write"{
                match fs::create_dir(&trash){
                    Ok(())=>{},
                    Err(e) if e.kind()==std::io::ErrorKind::AlreadyExists=>{},
                    Err(e)=>return Err(failure(e))
                }
            }
            match fs::symlink_metadata(&trash){
                Ok(meta) if meta.is_dir() && trash.canonicalize().map_err(failure)?.starts_with(&base)=>{},
                Err(e) if op=="kind" && e.kind()==std::io::ErrorKind::NotFound=>return Ok(Value::Null),
                _=>return Err("unsupportedPath".into())
            }
            child(&trash,name)?
        }else{child(&base,&path)?};
        match op.as_str(){
            "kind"=>match fs::symlink_metadata(&p){
                Ok(m) if m.is_file()=>Ok(json!("file")),
                Ok(m) if m.is_dir()=>Ok(json!("dir")),
                Err(e) if e.kind()==std::io::ErrorKind::NotFound=>Ok(Value::Null),
                _=>Err("workspaceUnavailable".into()),
            },
            "conflictHash" if path.starts_with(".tessera-trash/")=>Ok(json!(scan_hash(&p,LIMIT)?)),
            "read"=>Ok(json!(STANDARD.encode(read(&p)?))),
            "mkdir"=>{fs::create_dir_all(p).map_err(failure)?;Ok(Value::Null)},
            "rmdir"=>{
                require_empty_workspace_dir(&p)?;
                retain_before_change(&base,&p,None,require_empty_workspace_dir,||Ok(()))?;
                Ok(Value::Null)
            },
            "remove"|"removeCopied"=>{
                check(&p,expected.as_deref())?;
                let discard=if op=="removeCopied"{expected.as_deref()}else{None};
                retain_before_change(&base,&p,discard,|saved|check(saved,expected.as_deref()),||Ok(()))?;
                Ok(Value::Null)
            },
            "write"=>{
                let raw=STANDARD.decode(data.ok_or("invalidData")?).map_err(failure)?;
                if raw.len() as u64>LIMIT{return Err("sizeLimit".into())}
                let dir=p.parent().ok_or("unsupportedPath")?;
                fs::create_dir_all(dir).map_err(failure)?;
                let mut stage=tempfile::Builder::new().prefix(".tessera-stage-").tempfile_in(dir).map_err(failure)?;
                stage.write_all(&raw).map_err(failure)?;
                drop(raw);
                stage.as_file().sync_all().map_err(failure)?;
                let install=||stage.persist_noclobber(&p).map(|_|()).map_err(failure);
                if let Some(hash)=expected.as_deref(){
                    // The caller checked the live path. Verify the actual inode
                    // after the reversible rename and again before unlinking it.
                    if !fs::symlink_metadata(&p).map_err(failure)?.is_file(){return Err("workspaceChanged".into())}
                    retain_before_change(&base,&p,Some(hash),|saved|check(saved,Some(hash)),install)?;
                }else{
                    check(&p,None)?;
                    install()?;
                }
                Ok(Value::Null)
            },
            _=>Err("invalidOperation".into())
        }
    }).await.map_err(failure)?
}

#[tauri::command]
pub fn workspace_finish(app:tauri::AppHandle){app.exit(0);}

#[cfg(test)]
mod recovery_tests{
    use super::*;

    #[test]
    fn scan_skips_excluded_subtrees_and_keeps_other_paths(){
        let root=tempfile::tempdir().unwrap();
        let canonical=root.path().canonicalize().unwrap();
        let root=canonical.as_path();
        fs::create_dir_all(root.join("cache/nested")).unwrap();
        fs::write(root.join("cache/nested/hidden.txt"),b"skip").unwrap();
        fs::write(root.join("keep.txt"),b"include").unwrap();
        let mut listing=Vec::new();
        let excluded=regex::RegexSet::new([r"(?:^|/)cache(?:/|$)"]).unwrap();
        walk(root,root,&mut listing,&excluded,true).unwrap();
        assert_eq!(listing.len(),1);
        assert_eq!(listing[0]["path"],"keep.txt");
    }
    #[test]
    fn rejects_platform_path_aliases(){
        let directory=tempfile::tempdir().unwrap();
        let root=directory.path().canonicalize().unwrap();
        for path in ["notes. ","../notes","notes:stream","nested/NUL.txt","COM¹.log"]{
            assert_eq!(child(&root,path),Err("unsupportedPath".into()));
        }
        assert!(child(&root,"nested/note.md").is_ok());
    }

    #[test]
    fn changed_preimage_is_restored_before_install(){
        let directory=tempfile::tempdir().unwrap();
        let base=directory.path().canonicalize().unwrap();
        let file=base.join("edit");
        fs::write(&file,b"local edit").unwrap();
        let expected=format!("{:x}",Sha256::digest(b"before"));
        let result=retain_before_change(&base,&file,Some(&expected),|saved|check(saved,Some(&expected)),
            ||panic!("unexpected replacement"));
        assert_eq!(result,Err("workspaceChanged".to_string()));
        assert_eq!(fs::read(file).unwrap(),b"local edit");
    }

    #[test]
    fn unchanged_preimage_is_temporary(){
        let directory=tempfile::tempdir().unwrap();
        let base=directory.path().canonicalize().unwrap();
        let file=base.join("fixture.txt");
        fs::write(&file,b"before").unwrap();
        let expected=format!("{:x}",Sha256::digest(b"before"));
        retain_before_change(&base,&file,Some(&expected),|saved|check(saved,Some(&expected)),
            ||fs::write(&file,b"after").map_err(failure)).unwrap();
        assert_eq!(fs::read_dir(&base).unwrap().count(),1);
        assert_eq!(fs::read(file).unwrap(),b"after");
    }

    #[test]
    fn a_late_editor_write_survives_replacement(){
        let directory=tempfile::tempdir().unwrap();
        let base=directory.path().canonicalize().unwrap();
        let file=base.join("fixture.txt");
        fs::write(&file,b"before").unwrap();
        let expected=format!("{:x}",Sha256::digest(b"before"));
        retain_before_change(&base,&file,Some(&expected),|saved|{
            check(saved,Some(&expected))?;
            fs::write(saved,b"saved by editor").map_err(failure)?;
            Ok(())
        },||{
            fs::write(&file,b"new revision").map_err(failure)
        }).unwrap();
        assert_eq!(fs::read(&file).unwrap(),b"new revision");
        let entries=fs::read_dir(base.join(".tessera-trash")).unwrap().collect::<Result<Vec<_>,_>>().unwrap();
        assert_eq!(entries.len(),1);
        assert!(entries[0].file_type().unwrap().is_file());
        assert_eq!(fs::read(entries[0].path()).unwrap(),b"saved by editor");
    }

    #[test]
    fn a_nonempty_directory_is_restored_after_a_race(){
        let directory=tempfile::tempdir().unwrap();
        let folder=directory.path().join("nested");
        fs::create_dir(&folder).unwrap();
        require_empty_workspace_dir(&folder).unwrap();
        let unchanged=retain_before_change(directory.path(),&folder,None,|saved|{
            fs::write(saved.join("added.txt"),b"local only").map_err(failure)?;
            require_empty_workspace_dir(saved)
        },||Ok(()));
        assert_eq!(unchanged,Err("workspaceChanged".to_owned()));
        assert_eq!(fs::read(folder.join("added.txt")).unwrap(),b"local only");
    }

    #[test]
    fn completed_deletions_share_one_trash_without_overwriting(){
        let directory=tempfile::tempdir().unwrap();
        let base=directory.path().canonicalize().unwrap();
        let file=base.join("fixture.txt");
        for value in [b"first".as_slice(),b"second".as_slice()]{
            fs::write(&file,value).unwrap();
            retain_before_change(&base,&file,None,|_|Ok(()),||Ok(())).unwrap();
            assert!(!file.exists());
        }
        let mut copies=fs::read_dir(base.join(".tessera-trash")).unwrap()
            .map(|entry|fs::read(entry.unwrap().path()).unwrap()).collect::<Vec<_>>();
        copies.sort();
        assert_eq!(copies,vec![b"first".to_vec(),b"second".to_vec()]);
        assert_eq!(fs::read_dir(&base).unwrap().count(),1);
        let mut listing=Vec::new();
        walk(&base,&base,&mut listing,&regex::RegexSet::empty(),true).unwrap();
        assert!(listing.is_empty());
        assert_eq!(child(&base,".tessera-trash/fixture.txt"),Err("unsupportedPath".into()));
    }

    #[test]
    fn scan_restores_pending_archive_without_listing_recovery_files(){
        let directory=tempfile::tempdir().unwrap();
        let root=directory.path().canonicalize().unwrap();
        let archive=root.join(".tessera-recovery-interrupted");
        fs::create_dir_all(archive.join("contents")).unwrap();
        fs::write(archive.join("pending"),[]).unwrap();
        fs::write(archive.join("contents/fixture.txt"),b"saved").unwrap();
        let mut listing=Vec::new();
        walk(&root,&root,&mut listing,&regex::RegexSet::empty(),true).unwrap();
        assert_eq!(listing.len(),1);
        assert_eq!(listing[0]["path"],"fixture.txt");
        assert_eq!(fs::read(root.join("fixture.txt")).unwrap(),b"saved");
    }
}
