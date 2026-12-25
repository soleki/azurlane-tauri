use serde::Deserialize;
use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::Manager;

#[derive(Debug, Deserialize)]
pub struct DownloadItem {
    pub url: String,
    pub rel: String,
}

static STORAGE_OVERRIDE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

fn storage_override() -> &'static Mutex<Option<PathBuf>> {
    STORAGE_OVERRIDE.get_or_init(|| Mutex::new(None))
}

fn default_root(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .expect("failed to resolve app data dir")
}

fn app_root(app: &tauri::AppHandle) -> PathBuf {
    if let Some(custom) = storage_override().lock().unwrap().clone() {
        let _ = fs::create_dir_all(&custom);
        return custom;
    }
    let dir = default_root(app);
    let _ = fs::create_dir_all(&dir);
    dir
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    if !src.exists() {
        return Ok(());
    }
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else {
            fs::copy(&from, &to).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
fn get_storage_dir(app: tauri::AppHandle) -> String {
    app_root(&app).to_string_lossy().to_string()
}

#[tauri::command]
fn set_storage_dir(
    app: tauri::AppHandle,
    path: String,
    move_data: bool,
) -> Result<String, String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("empty path".to_string());
    }
    let target = PathBuf::from(path);
    fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    if move_data {
        let current = app_root(&app);
        if current != target {
            copy_dir_recursive(&current.join("ship_data"), &target.join("ship_data"))?;
            copy_dir_recursive(&current.join("live2d"), &target.join("live2d"))?;
        }
    }
    *storage_override().lock().unwrap() = Some(target.clone());
    Ok(target.to_string_lossy().to_string())
}

/// Ship IDs with downloaded data in the current storage root
/// (a ship_data/<shipId>/voicelines.json or audio folder marks a downloaded ship).
#[tauri::command]
fn scan_downloaded_ships(app: tauri::AppHandle) -> Vec<String> {
    let root = app_root(&app).join("ship_data");
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
                continue;
            }
            let has_texts = dir.join("voicelines.json").exists();
            let has_audio = dir
                .join("audio")
                .read_dir()
                .map(|mut d| d.next().is_some())
                .unwrap_or(false);
            if has_texts || has_audio {
                if let Some(name) = dir.file_name().and_then(|n| n.to_str()) {
                    out.push(name.to_string());
                }
            }
        }
    }
    out
}

fn http_client() -> reqwest::blocking::Client {
    reqwest::blocking::Client::builder()
        .user_agent("Mozilla/5.0")
        // Bound every request so a stalled connection fails instead of
        // hanging the download (and the viewer) forever.
        .connect_timeout(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .expect("failed to build http client")
}

/// Downloads (url, dest) pairs in parallel; returns the URLs that failed.
/// Existing non-empty files are skipped.
fn download_many(items: Vec<(String, PathBuf)>) -> Vec<String> {
    if items.is_empty() {
        return Vec::new();
    }
    let client = http_client();
    let next = AtomicUsize::new(0);
    let failed: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let items_ref = &items;
    let client_ref = &client;
    let next_ref = &next;
    let failed_ref = &failed;

    std::thread::scope(|scope| {
        for _ in 0..8usize.min(items.len()) {
            scope.spawn(move || loop {
                let i = next_ref.fetch_add(1, Ordering::SeqCst);
                if i >= items_ref.len() {
                    break;
                }
                let (url, dest) = &items_ref[i];
                if let Ok(meta) = fs::metadata(dest) {
                    if meta.is_file() && meta.len() > 0 {
                        continue;
                    }
                }
                let result = (|| -> Result<(), String> {
                    let resp = client_ref
                        .get(url.as_str())
                        .send()
                        .map_err(|e| e.to_string())?;
                    if !resp.status().is_success() {
                        return Err(format!("HTTP {}", resp.status()));
                    }
                    let bytes = resp.bytes().map_err(|e| e.to_string())?;
                    if let Some(parent) = dest.parent() {
                        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                    }
                    fs::write(dest, &bytes).map_err(|e| e.to_string())
                })();
                if result.is_err() {
                    failed_ref.lock().unwrap().push(url.clone());
                }
            });
        }
    });

    failed.into_inner().unwrap_or_default()
}

#[tauri::command]
async fn download_files(
    app: tauri::AppHandle,
    items: Vec<DownloadItem>,
) -> Result<Vec<String>, String> {
    let root = app_root(&app);
    let failed = tauri::async_runtime::spawn_blocking(move || {
        let pairs: Vec<(String, PathBuf)> = items
            .into_iter()
            .map(|it| (it.url, root.join(it.rel)))
            .collect();
        download_many(pairs)
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(failed)
}

#[tauri::command]
async fn download_l2d(app: tauri::AppHandle, model_id: String) -> Result<String, String> {
    let root = app_root(&app);
    let result = tauri::async_runtime::spawn_blocking(move || download_l2d_blocking(&root, &model_id))
        .await
        .map_err(|e| e.to_string())??;
    Ok(result)
}

fn download_l2d_blocking(root: &Path, model_id: &str) -> Result<String, String> {
    let model_dir = root.join("live2d").join(model_id);
    fs::create_dir_all(&model_dir).map_err(|e| e.to_string())?;
    let local_model_path = model_dir.join(format!("{model_id}.model3.json"));

    // Bungaku-moe stores models with Git LFS: raw.githubusercontent serves
    // 130-byte pointer files, so downloads must use the media host.
    // Folder/file casing varies (Z23 vs z23): try exact/lower/upper variants.
    // JSON files are regular git blobs (raw host); moc3/textures are Git LFS
    // objects (media host). Using the wrong host 404s or returns pointers.
    let raw_base = format!(
        "https://raw.githubusercontent.com/bungaku-moe/AzurLaneLive2D/main/Live2D/{model_id}"
    );
    let media_base = format!(
        "https://media.githubusercontent.com/media/bungaku-moe/AzurLaneLive2D/main/Live2D/{model_id}"
    );
    let client = http_client();
    let model_bytes = if local_model_path.exists() && fs::metadata(&local_model_path).map(|m| m.len()).unwrap_or(0) > 0 {
        None
    } else {
        let mut candidates: Vec<String> = Vec::new();
        for cand in [model_id.to_string(), model_id.to_lowercase(), model_id.to_uppercase()] {
            if !candidates.contains(&cand) {
                candidates.push(cand);
            }
        }
        let mut found: Option<Vec<u8>> = None;
        for name in &candidates {
            let url = format!("{raw_base}/{name}.model3.json");
            if let Ok(resp) = client.get(&url).send() {
                if resp.status().is_success() {
                    if let Ok(bytes) = resp.bytes() {
                        found = Some(bytes.to_vec());
                        break;
                    }
                }
            }
        }
        match found {
            Some(bytes) => {
                fs::write(&local_model_path, &bytes).map_err(|e| e.to_string())?;
                Some(bytes)
            }
            None => {
                return Err(format!(
                    "Failed to download model3.json for {model_id} from bungaku-moe"
                ))
            }
        }
    };

    let model_json_text = match &model_bytes {
        Some(bytes) => String::from_utf8_lossy(bytes).to_string(),
        None => fs::read_to_string(&local_model_path).map_err(|e| e.to_string())?,
    };
    let mut model_json: serde_json::Value =
        serde_json::from_str(&model_json_text).map_err(|e| e.to_string())?;

    // Azur Lane model3.json files ship without HitAreas, which Pixi needs for
    // tap hit-testing. Inject the standard touch areas (drawable IDs the
    // Unity viewer relies on) and persist the patched file locally.
    if model_json.get("HitAreas").is_none() {
        model_json["HitAreas"] = serde_json::json!([
            {"Name": "TouchHead", "Id": "TouchHead"},
            {"Name": "TouchBody", "Id": "TouchBody"},
            {"Name": "TouchSpecial", "Id": "TouchSpecial"}
        ]);
        let patched = serde_json::to_string(&model_json).map_err(|e| e.to_string())?;
        let _ = fs::write(&local_model_path, patched);
    }

    let mut refs: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push_ref = |r: &str| {
        let r = r.trim();
        if !r.is_empty() && seen.insert(r.to_string()) {
            refs.push(r.to_string());
        }
    };
    if let Some(fr) = model_json.get("FileReferences") {
        for key in ["Moc", "Physics", "Pose", "DisplayInfo"] {
            if let Some(s) = fr.get(key).and_then(|v| v.as_str()) {
                push_ref(s);
            }
        }
        if let Some(textures) = fr.get("Textures").and_then(|v| v.as_array()) {
            for t in textures {
                if let Some(s) = t.as_str() {
                    push_ref(s);
                }
            }
        }
        if let Some(motions) = fr.get("Motions").and_then(|v| v.as_object()) {
            for group in motions.values() {
                if let Some(arr) = group.as_array() {
                    for m in arr {
                        if let Some(s) = m.get("File").and_then(|v| v.as_str()) {
                            push_ref(s);
                        }
                    }
                }
            }
        }
        if let Some(exprs) = fr.get("Expressions").and_then(|v| v.as_array()) {
            for e in exprs {
                if let Some(s) = e.get("File").and_then(|v| v.as_str()) {
                    push_ref(s);
                }
            }
        }
    }

    let items: Vec<(String, PathBuf)> = refs
        .into_iter()
        .map(|r| {
            let host_base = if r.to_lowercase().ends_with(".json") {
                &raw_base
            } else {
                &media_base
            };
            (format!("{host_base}/{r}"), model_dir.join(&r))
        })
        .collect();
    let failed = download_many(items);
    if !failed.is_empty() {
        eprintln!("[l2d] {model_id}: {} files failed to download", failed.len());
    }
    Ok(model_id.to_string())
}

#[tauri::command]
fn delete_paths(app: tauri::AppHandle, rels: Vec<String>) {
    let root = app_root(&app);
    for rel in rels {
        let path = root.join(&rel);
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path);
        } else if path.exists() {
            let _ = fs::remove_file(&path);
        }
    }
}

#[tauri::command]
fn write_text_file(app: tauri::AppHandle, rel: String, content: String) -> Result<(), String> {
    let path = app_root(&app).join(&rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(&path, content).map_err(|e| e.to_string())
}

static SERVER_BASE: OnceLock<String> = OnceLock::new();

fn content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" => "text/html",
        "js" => "text/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ogg" => "audio/ogg",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

/// Starts (once) a loopback HTTP server over the app-data dir so the WebView
/// (PixiJS) and <img> tags can load downloaded models/images with CORS.
/// Returns the base URL, e.g. http://127.0.0.1:PORT/
#[tauri::command]
fn serve_appdata(app: tauri::AppHandle) -> Result<String, String> {
    if let Some(existing) = SERVER_BASE.get() {
        return Ok(existing.clone());
    }
    let root = app_root(&app);
    // Pick a free port first (tiny_http 0.12 has no port() accessor).
    let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    drop(listener);
    let server = tiny_http::Server::http(format!("127.0.0.1:{port}")).map_err(|e| e.to_string())?;
    let base = format!("http://127.0.0.1:{port}/");
    let _ = SERVER_BASE.set(base.clone());

    std::thread::spawn(move || {
        let default_root = root.clone();
        for mut request in server.incoming_requests() {
            // Re-read the storage root per request so switching folders in
            // Settings takes effect without restarting the server.
            let current_root = storage_override()
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| default_root.clone());
            let root_canon = fs::canonicalize(&current_root).unwrap_or_else(|_| current_root.clone());
            let raw_url = request.url().to_string();
            let path_part = raw_url.split('?').next().unwrap_or("").trim_start_matches('/');
            let decoded = percent_decode(path_part);
            let file_path = root_canon.join(&decoded);
            let canon = fs::canonicalize(&file_path).ok();
            let is_inside = canon
                .as_ref()
                .map(|c| c.starts_with(&root_canon))
                .unwrap_or(false);
            if !is_inside || !canon.as_ref().unwrap().is_file() {
                let _ = request.respond(
                    tiny_http::Response::from_string("not found")
                        .with_status_code(404)
                        .with_header(cors_header()),
                );
                continue;
            }
            let canon = canon.unwrap();
            match fs::read(&canon) {
                Ok(bytes) => {
                    let ct = tiny_http::Header::from_bytes(
                        &b"Content-Type"[..],
                        content_type(&canon).as_bytes(),
                    )
                    .unwrap();
                    let _ = request.respond(
                        tiny_http::Response::from_data(bytes)
                            .with_header(ct)
                            .with_header(cors_header()),
                    );
                }
                Err(_) => {
                    let _ = request.respond(
                        tiny_http::Response::from_string("error")
                            .with_status_code(500)
                            .with_header(cors_header()),
                    );
                }
            }
        }
    });

    Ok(base)
}

fn cors_header() -> tiny_http::Header {
    tiny_http::Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..]).unwrap()
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

// ---------------- Backup (zip) ----------------

fn zip_dir<W: Write + std::io::Seek>(
    writer: &mut zip::ZipWriter<W>,
    root: &Path,
    dir: &Path,
    options: zip::write::SimpleFileOptions,
) -> Result<(), String> {
    if !dir.exists() {
        return Ok(());
    }
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        for entry in fs::read_dir(&current).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else {
                let rel = path
                    .strip_prefix(root)
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .replace('\\', "/");
                writer
                    .start_file(rel, options)
                    .map_err(|e| e.to_string())?;
                let mut f = fs::File::open(&path).map_err(|e| e.to_string())?;
                std::io::copy(&mut f, writer).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

#[tauri::command]
async fn export_backup(
    app: tauri::AppHandle,
    dest: String,
    prefs_json: String,
) -> Result<String, String> {
    let root = app_root(&app);
    tauri::async_runtime::spawn_blocking(move || export_backup_blocking(&root, &dest, &prefs_json))
        .await
        .map_err(|e| e.to_string())?
}

fn export_backup_blocking(root: &Path, dest: &str, prefs_json: &str) -> Result<String, String> {
    let file = fs::File::create(dest).map_err(|e| e.to_string())?;
    let mut writer = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    zip_dir(&mut writer, root, &root.join("ship_data"), options)?;
    zip_dir(&mut writer, root, &root.join("live2d"), options)?;
    writer
        .start_file("prefs.json", options)
        .map_err(|e| e.to_string())?;
    writer.write_all(prefs_json.as_bytes()).map_err(|e| e.to_string())?;
    writer.finish().map_err(|e| e.to_string())?;
    Ok(dest.to_string())
}

#[tauri::command]
async fn import_backup(app: tauri::AppHandle, src: String) -> Result<String, String> {
    let root = app_root(&app);
    tauri::async_runtime::spawn_blocking(move || import_backup_blocking(&root, &src))
        .await
        .map_err(|e| e.to_string())?
}

fn import_backup_blocking(root: &Path, src: &str) -> Result<String, String> {
    let file = fs::File::open(src).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    let mut prefs_content = String::new();
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().to_string();
        if name.contains("..") || name.starts_with('/') || name.starts_with('\\') {
            continue;
        }
        let allowed = name.starts_with("ship_data/")
            || name.starts_with("live2d/")
            || name == "prefs.json";
        if !allowed || name.ends_with('/') {
            continue;
        }
        if name == "prefs.json" {
            entry.read_to_string(&mut prefs_content).map_err(|e| e.to_string())?;
            continue;
        }
        let dest = root.join(&name);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out = fs::File::create(&dest).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
    }
    Ok(prefs_content)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            download_files,
            download_l2d,
            get_storage_dir,
            set_storage_dir,
            scan_downloaded_ships,
            delete_paths,
            write_text_file,
            serve_appdata,
            export_backup,
            import_backup
        ])
        .run(tauri::generate_context!())
        .expect("error while running azurlane-tauri application");
}
