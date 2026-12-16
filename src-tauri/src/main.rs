#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Mutex;

use tauri::{Manager, RunEvent};

#[cfg(not(debug_assertions))]
use std::time::Duration;

#[cfg(not(debug_assertions))]
const SERVER_START_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(not(debug_assertions))]
const SERVER_POLL_INTERVAL: Duration = Duration::from_millis(100);

struct ServerProcess(Mutex<Option<std::process::Child>>);

#[cfg(any(not(debug_assertions), test))]
fn local_server_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/")
}

#[cfg(any(not(debug_assertions), test))]
fn pick_free_port() -> std::io::Result<u16> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    listener.local_addr().map(|addr| addr.port())
}

/// Escapes a message so it can be placed inside a single-quoted JS string.
#[cfg(any(not(debug_assertions), test))]
fn escape_js_message(message: &str) -> String {
    let mut escaped = String::with_capacity(message.len() + 16);
    for ch in message.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '\'' => escaped.push_str("\\'"),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '<' => escaped.push_str("\\u003c"),
            '>' => escaped.push_str("\\u003e"),
            '&' => escaped.push_str("\\u0026"),
            c if c.is_control() => {}
            c => escaped.push(c),
        }
    }
    escaped
}

// Production only: start the bundled Next.js standalone server on a free
// local port. Dev mode uses `npm run dev` through Tauri's beforeDevCommand.
#[cfg(not(debug_assertions))]
fn start_next_server(app: &tauri::AppHandle) -> Result<(u16, std::process::Child), String> {
    use std::process::{Command, Stdio};

    let server_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Could not find the app resources: {e}"))?
        .join("next-server");
    let server_js = server_dir.join("server.js");
    if !server_js.is_file() {
        return Err(format!("Missing server file: {}", server_js.display()));
    }

    let port = pick_free_port().map_err(|e| format!("Could not find a free local port: {e}"))?;

    let mut command = Command::new("node");
    command
        .arg(&server_js)
        .current_dir(&server_dir)
        .env("PORT", port.to_string())
        .env("HOSTNAME", "127.0.0.1")
        .env("NODE_ENV", "production")
        .env("NEXT_TELEMETRY_DISABLED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let child = command.spawn().map_err(|e| {
        format!(
            "Could not start Node.js: {e}. Install Node.js 20 or newer from https://nodejs.org and start DhakaFLIX again."
        )
    })?;

    Ok((port, child))
}

#[cfg(not(debug_assertions))]
fn server_exited(app: &tauri::AppHandle) -> bool {
    let Some(state) = app.try_state::<ServerProcess>() else {
        return false;
    };
    let Ok(mut guard) = state.0.lock() else {
        return false;
    };
    match guard.as_mut() {
        Some(child) => matches!(child.try_wait(), Ok(Some(_)) | Err(_)),
        None => true,
    }
}

#[cfg(not(debug_assertions))]
fn wait_for_server(app: &tauri::AppHandle, port: u16) -> Result<(), String> {
    use std::net::{SocketAddr, TcpStream};

    let addr: SocketAddr = format!("127.0.0.1:{port}")
        .parse()
        .map_err(|_| "Could not read the local server address.".to_string())?;
    let deadline = std::time::Instant::now() + SERVER_START_TIMEOUT;

    while std::time::Instant::now() < deadline {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok() {
            return Ok(());
        }
        if server_exited(app) {
            return Err(
                "The local DhakaFLIX server stopped before it was ready. Check that Node.js 20 or newer is installed and start DhakaFLIX again."
                    .to_string(),
            );
        }
        std::thread::sleep(SERVER_POLL_INTERVAL);
    }

    Err(format!(
        "The local DhakaFLIX server did not start within {} seconds. Restart the app and try again.",
        SERVER_START_TIMEOUT.as_secs()
    ))
}

#[cfg(not(debug_assertions))]
fn show_startup_error(app: &tauri::AppHandle, message: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let script = format!(
            "(() => {{ const status = document.getElementById('status'); if (status) {{ status.textContent = '{}'; status.classList.add('error'); }} const spinner = document.querySelector('.spinner'); if (spinner) spinner.style.display = 'none'; }})();",
            escape_js_message(message)
        );
        let _ = window.eval(script);
    }
}

#[cfg(not(debug_assertions))]
fn wait_and_navigate(app: tauri::AppHandle, port: u16) {
    match wait_for_server(&app, port) {
        Ok(()) => {
            if let Ok(url) = local_server_url(port).parse::<tauri::Url>() {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.navigate(url);
                }
            }
        }
        Err(message) => {
            eprintln!("DhakaFLIX startup error: {message}");
            show_startup_error(&app, &message);
        }
    }
}

fn main() {
    tauri::Builder::default()
        .manage(ServerProcess(Mutex::new(None)))
        .setup(|app| {
            #[cfg(not(debug_assertions))]
            {
                match start_next_server(app.handle()) {
                    Ok((port, child)) => {
                        if let Ok(mut guard) = app.state::<ServerProcess>().0.lock() {
                            *guard = Some(child);
                        }
                        let handle = app.handle().clone();
                        std::thread::spawn(move || wait_and_navigate(handle, port));
                    }
                    Err(err) => {
                        eprintln!("DhakaFLIX startup error: {err}");
                        show_startup_error(app.handle(), &err);
                    }
                }
            }
            #[cfg(debug_assertions)]
            let _ = app;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building DhakaFLIX")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<ServerProcess>() {
                    if let Ok(mut guard) = state.0.lock() {
                        if let Some(mut child) = guard.take() {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_url_uses_loopback_and_port() {
        assert_eq!(local_server_url(3456), "http://127.0.0.1:3456/");
    }

    #[test]
    fn picked_port_can_be_bound() {
        let port = pick_free_port().expect("a free port is available");
        assert_ne!(port, 0);
        assert!(std::net::TcpListener::bind(("127.0.0.1", port)).is_ok());
    }

    #[test]
    fn js_message_escapes_special_characters() {
        assert_eq!(
            escape_js_message("a'b\\c\nd<e>&"),
            "a\\'b\\\\c\\nd\\u003ce\\u003e\\u0026"
        );
    }
}
