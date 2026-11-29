#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod sync_mail;
mod workspace;
mod sync_secrets;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            workspace::workspace_app_choose, workspace::workspace_launch, workspace::workspace_finish, workspace::workspace_choose, workspace::workspace_io,
            sync_secrets::sync_secret_store, sync_secrets::sync_secret_load,
            sync_secrets::sync_secret_remove, sync_mail::sync_mail_send, sync_mail::sync_mail_fetch
        ])
        .run(tauri::generate_context!()).expect("Tessera startup failed");
}
