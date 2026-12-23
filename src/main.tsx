// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;
mod helper;
mod logging;
#[cfg(target_os = "macos")]
mod macos;
mod restore;
mod updater;

use tauri::webview::PageLoadEvent;
use tauri::{Manager, RunEvent, WindowEvent};

// The label Tauri gives to the window defined in `tauri.conf.json`.
const MAIN_LABEL: &str = "main";

#[cfg(target_os = "windows")]
mod ableton_overlay {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::thread;
    use std::time::Duration;
    use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, Position, Size};
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetForegroundWindow, GetWindowRect, GetWindowTextW, IsIconic,
        IsWindowVisible,
    };

    /// Dati passati alla callback di EnumWindows per trovare la finestra di Ableton Live.
    struct SearchData {
        hwnd: Option<HWND>,
    }

    unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
        if !IsWindowVisible(hwnd).as_bool() {
            return BOOL(1);
        }

        let mut buf = [0u16; 512];
        let len = GetWindowTextW(hwnd, &mut buf);
        if len > 0 {
            let title = OsString::from_wide(&buf[..len as usize])
                .to_string_lossy()
                .into_owned();

            if title.contains("Ableton Live") {
                let data = &mut *(lparam.0 as *mut SearchData);
                data.hwnd = Some(hwnd);
                return BOOL(0); // Trovata, ferma la ricerca
            }
        }
        BOOL(1)
    }

    /// Cerca l'handle (HWND) della finestra principale di Ableton Live.
    fn find_ableton_window() -> Option<HWND> {
        let mut data = SearchData { hwnd: None };
        unsafe {
            let _ = EnumWindows(
                Some(enum_windows_proc),
                LPARAM(&mut data as *mut SearchData as isize),
            );
        }
        data.hwnd
    }

    /// Avvia il thread in background che aggancia Splicedd al browser di Ableton.
    pub fn start_tracking(app: AppHandle) {
        thread::spawn(move || {
            let mut last_rect: Option<(i32, i32, u32, u32)> = None;
            let mut is_shown = true;

            loop {
                thread::sleep(Duration::from_millis(24)); // ~40 FPS tracking

                let Some(window) = app.get_webview_window(super::MAIN_LABEL) else {
                    break;
                };

                let Some(ableton_hwnd) = find_ableton_window() else {
                    if is_shown {
                        let _ = window.hide();
                        is_shown = false;
                    }
                    continue;
                };

                unsafe {
                    let is_minimized = IsIconic(ableton_hwnd).as_bool();
                    let fg = GetForegroundWindow();
                    let self_hwnd = window.hwnd().ok().map(|h| HWND(h.0 as _));

                    // Mostra l'overlay solo se Ableton (o Splicedd stesso) è in primo piano e non è ridotto a icona
                    let is_active = !is_minimized
                        && (fg == ableton_hwnd || Some(fg) == self_hwnd);

                    if !is_active {
                        if is_shown {
                            let _ = window.hide();
                            is_shown = false;
                        }
                        continue;
                    }

                    let mut rect = RECT::default();
                    if GetWindowRect(ableton_hwnd, &mut rect).is_ok() {
                        // Coordinate calibrate sul pannello sinistro (Browser di Ableton Live).
                        // Puoi regolare questi offset in base alla scala del tuo schermo (DPI) / zoom di Live.
                        let top_offset = 105;    // Altezza barra menu + barra trasporto
                        let bottom_offset = 45;  // Altezza barra di stato in basso
                        let left_offset = 12;    // Margine sinistro finestra
                        let browser_width = 400; // Larghezza desiderata dell'overlay nel browser

                        let x = rect.left + left_offset;
                        let y = rect.top + top_offset;
                        let w = browser_width;
                        let h = (rect.bottom - rect.top - top_offset - bottom_offset).max(300) as u32;

                        let current_rect = (x, y, w, h);
                        if last_rect != Some(current_rect) {
                            let _ = window.set_position(Position::Physical(PhysicalPosition { x, y }));
                            let _ = window.set_size(Size::Physical(PhysicalSize { width: w, height: h }));
                            last_rect = Some(current_rect);
                        }

                        if !is_shown {
                            let _ = window.show();
                            is_shown = true;
                        }
                    }
                }
            }
        });
    }
}

fn main() {
    // WebKitGTK's DMA-BUF renderer fails on many Linux GPU setups (notably NVIDIA
    // and some Wayland compositors), leaving the window completely blank. Fall
    // back to the older renderer unless the user has explicitly chosen otherwise.
    // This must happen before any threads are spawned (set_var isn't thread-safe).
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    logging::install_panic_hook();

    tauri::Builder::default()
        // Needs to come first, so that the other plugins can log.
        .plugin(logging::init())
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_shell::init())
        .on_page_load(|webview, payload| {
            // A page load of the main window that isn't the first one means that the
            // webview was reloaded, or that its process crashed and got restarted.
            log::info!(
                "[{}] page load {}: {}",
                webview.label(),
                match payload.event() {
                    PageLoadEvent::Started => "started",
                    PageLoadEvent::Finished => "finished",
                },
                logging::strip_query(payload.url().as_str())
            );
        })
        .on_window_event(|window, event| match event {
            WindowEvent::Focused(focused) => log::debug!("[{}] focused: {focused}", window.label()),
            #[cfg(target_os = "macos")]
            WindowEvent::CloseRequested { api, .. } if window.label() == MAIN_LABEL => {
                log::info!("[{}] close requested, hiding", window.label());
                api.prevent_close();
                macos::hide_main_window(window);
            }
            WindowEvent::CloseRequested { .. } => log::info!("[{}] close requested", window.label()),
            WindowEvent::Destroyed => {
                log::info!("[{}] destroyed", window.label());

                // The (hidden) window of the helper would otherwise keep us running in the background.
                if window.label() == MAIN_LABEL {
                    window.app_handle().exit(0);
                }
            }
            _ => {}
        })
        .setup(|app| {
            logging::start_session(app.handle());

            // Create this before the frontend starts. The config loader and
            // writer can then safely access config.json through the fs plugin.
            std::fs::create_dir_all(app.path().app_config_dir()?)?;

            helper::create(app.handle())?;

            #[cfg(target_os = "windows")]
            ableton_overlay::start_tracking(app.handle().clone());

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            files::write_sample_file,
            files::file_exists,
            files::dir_exists,
            restore::restore_sample,
            updater::fetch_releases,
            updater::install_update,
            logging::write_log_entries,
            logging::set_verbose_logging,
            logging::list_log_files,
            logging::read_log_file,
            logging::open_log_dir
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| match event {
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { has_visible_windows, .. } => {
                log::info!("reopened (has visible windows: {has_visible_windows})");
                if !has_visible_windows {
                    macos::show_main_window(_app);
                }
            }
            RunEvent::Exit => {
                log::info!("exiting");
                log::logger().flush();
            }
            _ => {}
        });
}
