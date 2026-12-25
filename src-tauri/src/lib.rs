mod mcp;
mod transport;
use transport::commands::{transport_close, transport_send_data, ActiveConnection};

use transport::gatt::{gatt_connect, gatt_list_devices};
use transport::serial::{serial_connect, serial_list_devices};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_cli::init())
        .manage(ActiveConnection::default())
        .manage(mcp::Bridge::default())
        .invoke_handler(tauri::generate_handler![
            mcp::mcp_start,
            mcp::mcp_stop,
            mcp::mcp_reply,
            transport_send_data,
            transport_close,
            gatt_list_devices,
            gatt_connect,
            serial_list_devices,
            serial_connect,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
