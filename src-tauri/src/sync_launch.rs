use tauri::Manager;

pub fn requested(arguments: impl IntoIterator<Item=String>) -> bool {
    arguments.into_iter().skip(1).any(|argument|argument=="--sync")
}

pub fn workspace_quiet_launch() -> bool {
    requested(std::env::args())
}

#[tauri::command]
pub fn workspace_launch_mode() -> bool {
    let quiet = workspace_quiet_launch();
    if quiet {
        eprintln!("Tessera: sync frontend connected");
    }
    quiet
}

#[tauri::command]
pub fn workspace_hide_quiet_window(app:tauri::AppHandle) -> Result<(),String> {
    if workspace_quiet_launch(){
        eprintln!("Tessera: sync settings loaded");
        if let Some(window)=app.get_webview_window("main"){
            window.hide().map_err(|_|"windowUnavailable")?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn workspace_report_sync(app:tauri::AppHandle, message:String) -> Result<(),String> {
    if message.len()>1024 || message.chars().any(char::is_control){
        return Err("invalidSyncReport".into());
    }
    if workspace_quiet_launch(){
        eprintln!("{message}");
    }
    let identifier=app.config().identifier.clone();
    let displayed=tauri::async_runtime::spawn_blocking(move||notify(&identifier,&message))
        .await.map_err(|_|"notificationUnavailable")?;
    if workspace_quiet_launch(){
        if displayed{
            app.exit(0);
        }else if let Some(window)=app.get_webview_window("main"){
            window.center().map_err(|_|"notificationUnavailable")?;
            window.show().map_err(|_|"notificationUnavailable")?;
            let _=window.set_focus();
        }
    }
    if displayed {Ok(())} else {Err("notificationUnavailable".into())}
}

#[cfg(any(windows,target_os="macos"))]
fn notify(identifier:&str,message:&str)->bool{
    let mut notification=notify_rust::Notification::new();
    notification.summary("Tessera").body(message);
    #[cfg(windows)]
    notification.app_id(identifier);
    #[cfg(target_os="macos")]
    {
        static CONFIGURED:std::sync::OnceLock<bool>=std::sync::OnceLock::new();
        if !*CONFIGURED.get_or_init(||notify_rust::set_application(identifier).is_ok()){return false;}
    }
    notification.show().is_ok()
}

#[cfg(not(any(windows,target_os="macos")))]
fn notify(_: &str,_: &str)->bool{false}

#[cfg(test)]
mod tests{
    use super::requested;

    #[test]
    fn only_the_exact_one_shot_argument_starts_sync() {
        assert!(requested(["Tessera","--sync"].map(str::to_owned)));
        assert!(!requested(["Tessera","--sync-now"].map(str::to_owned)));
        assert!(!requested(["Tessera"].map(str::to_owned)));
    }
}
