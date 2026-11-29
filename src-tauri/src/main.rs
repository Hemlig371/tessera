#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod sync_mail;
mod sync_launch;
mod workspace;
mod sync_secrets;
use tauri::{Emitter,Manager};

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app,arguments,_|{
            if sync_launch::requested(arguments){
                let _=app.emit_to("main","workspace-sync-requested",());
            }else if let Some(window)=app.get_webview_window("main"){
                let _=window.show();
                let _=window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app|{
            if !sync_launch::workspace_quiet_launch(){
                if let Some(window)=app.get_webview_window("main"){window.show()?;}
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            workspace::workspace_finish, workspace::workspace_choose, workspace::workspace_io,
            sync_launch::workspace_quiet_launch, sync_launch::workspace_report_sync,
            sync_secrets::sync_secret_store, sync_secrets::sync_secret_load,
            sync_secrets::sync_secret_remove, sync_mail::sync_mail_send, sync_mail::sync_mail_fetch
        ])
        .run(tauri::generate_context!()).expect("Tessera startup failed");
}
