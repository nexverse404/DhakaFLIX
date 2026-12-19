#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(any(not(debug_assertions), test))]
mod catalog;
#[cfg(any(not(debug_assertions), test))]
mod proxy;
#[cfg(any(not(debug_assertions), test))]
mod server;
#[cfg(any(not(debug_assertions), test))]
mod tmdb;

#[cfg(not(debug_assertions))]
use tauri::Manager;

#[cfg(not(debug_assertions))]
use std::time::Duration;

#[cfg(not(debug_assertions))]
const SERVER_START_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(not(debug_assertions))]
const SERVER_POLL_INTERVAL: Duration = Duration::from_millis(100);

#[cfg(any(not(debug_assertions), test))]
fn local_server_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/")
}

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

// Production only: start the in-process Rust HTTP server. It serves the static
// Next.js export and the local API/stream routes. No Node.js is needed.
#[cfg(not(debug_assertions))]
fn start_local_server(app: &tauri::AppHandle) -> Result<u16, String> {
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|e| format!("Could not find the app resources: {e}"))?;
    let web_dir = resource_dir.join("web");
    if !web_dir.join("index.html").is_file() {
        return Err(format!("Missing app files: {}", web_dir.display()));
    }

    let listener = std::net::TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("Could not find a free local port: {e}"))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Could not prepare the local server: {e}"))?;
    let port = listener
        .local_addr()
        .map(|addr| addr.port())
        .map_err(|e| format!("Could not read the local server port: {e}"))?;

    let (router, _state) = server::build_router(web_dir);
    std::thread::spawn(move || {
        let runtime = match tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(error) => {
                eprintln!("DhakaFLIX server runtime error: {error}");
                return;
            }
        };
        runtime.block_on(async move {
            match tokio::net::TcpListener::from_std(listener) {
                Ok(listener) => {
                    if let Err(error) = axum::serve(listener, router).await {
                        eprintln!("DhakaFLIX local server error: {error}");
                    }
                }
                Err(error) => eprintln!("DhakaFLIX local listener error: {error}"),
            }
        });
    });

    Ok(port)
}

#[cfg(not(debug_assertions))]
fn wait_for_server(port: u16) -> Result<(), String> {
    use std::net::{SocketAddr, TcpStream};

    let addr: SocketAddr = format!("127.0.0.1:{port}")
        .parse()
        .map_err(|_| "Could not read the local server address.".to_string())?;
    let deadline = std::time::Instant::now() + SERVER_START_TIMEOUT;

    while std::time::Instant::now() < deadline {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok() {
            return Ok(());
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
    match wait_for_server(port) {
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
        .setup(|app| {
            #[cfg(not(debug_assertions))]
            {
                match start_local_server(app.handle()) {
                    Ok(port) => {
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
        .run(|_app_handle, _event| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_url_uses_loopback_and_port() {
        assert_eq!(local_server_url(3456), "http://127.0.0.1:3456/");
    }

    #[cfg(any(not(debug_assertions), test))]
    #[test]
    fn js_message_escapes_special_characters() {
        assert_eq!(
            escape_js_message("a'b\\c\nd<e>&"),
            "a\\'b\\\\c\\nd\\u003ce\\u003e\\u0026"
        );
    }
}
