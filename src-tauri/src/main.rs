#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod sync_mail;
mod imap_transport;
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
                if sync_launch::workspace_quiet_launch(){let _=window.center();}
                let _=window.show();
                let _=window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app|{
            if let Some(window)=app.get_webview_window("main"){
                if !sync_launch::workspace_quiet_launch(){
                    window.show()?;
                }
                #[cfg(target_os="macos")]
                if sync_launch::workspace_quiet_launch(){
                    // WebKit needs an onscreen window to initialize reliably.
                    // The frontend hides it after loading the saved configuration.
                    window.show()?;
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            workspace::workspace_finish, workspace::workspace_choose, workspace::workspace_io,
            sync_launch::workspace_launch_mode, sync_launch::workspace_report_sync,
            sync_launch::workspace_hide_quiet_window,
            sync_secrets::sync_secret_store, sync_secrets::sync_secret_load,
            sync_secrets::sync_secret_remove, sync_mail::sync_mail_send, sync_mail::sync_mail_fetch, sync_mail::sync_mail_smtp_size, sync_mail::sync_mail_close
        ])
        .run(tauri::generate_context!()).expect("Tessera startup failed");
}
