use arboard::Clipboard;
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

pub const MAX_IMAGE_PIXELS: usize = 16_000_000;
pub const MAX_SESSION_IMAGE_BYTES: usize = 128 * 1024 * 1024;
pub const IMAGE_DIR_PREFIX: &str = "terminal-motion-images-";

#[derive(Default)]
pub struct SessionImageState {
    pub directory: Option<PathBuf>,
    pub bytes: usize,
    pub closed: bool,
}

pub enum ClipboardContent {
    Png(Vec<u8>),
    Text(String),
    Error(String),
}

pub fn encode_rgba_to_png(width: usize, height: usize, rgba: &[u8]) -> Result<Vec<u8>, String> {
    if width == 0 || height == 0 || width.saturating_mul(height) > MAX_IMAGE_PIXELS {
        return Err("截图过大，请裁剪后粘贴。".to_string());
    }
    let expected = width
        .checked_mul(height)
        .and_then(|p| p.checked_mul(4))
        .ok_or_else(|| "截图过大，请裁剪后粘贴。".to_string())?;
    if rgba.len() < expected {
        return Err("无法读取剪贴板或保存临时截图。".to_string());
    }

    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|_| "无法读取剪贴板或保存临时截图。".to_string())?;
        writer
            .write_image_data(&rgba[..expected])
            .map_err(|_| "无法读取剪贴板或保存临时截图。".to_string())?;
    }
    Ok(out)
}

pub fn save_session_png(
    image_directory: &mut Option<PathBuf>,
    image_bytes: &mut usize,
    png_bytes: &[u8],
) -> Result<String, String> {
    let next_bytes = image_bytes.saturating_add(png_bytes.len());
    if next_bytes > MAX_SESSION_IMAGE_BYTES {
        return Err("此会话的临时截图已达到 128 MiB。".to_string());
    }

    let dir = match image_directory {
        Some(existing) => existing.clone(),
        None => {
            let created = std::env::temp_dir()
                .join(format!("terminal-motion-images-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&created)
                .map_err(|_| "无法读取剪贴板或保存临时截图。".to_string())?;
            *image_directory = Some(created.clone());
            created
        }
    };

    let file_path = dir.join(format!("{}.png", uuid::Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file_path)
        .map_err(|_| "无法读取剪贴板或保存临时截图。".to_string())?;
    file.write_all(png_bytes)
        .map_err(|_| "无法读取剪贴板或保存临时截图。".to_string())?;

    *image_bytes = next_bytes;
    Ok(file_path.to_string_lossy().into_owned())
}

pub fn read_clipboard_unlocked() -> ClipboardContent {
    let Ok(mut clipboard) = Clipboard::new() else {
        return ClipboardContent::Error("无法读取剪贴板或保存临时截图。".to_string());
    };

    if let Ok(image) = clipboard.get_image() {
        if image.width > 0 && image.height > 0 {
            return match encode_rgba_to_png(image.width, image.height, image.bytes.as_ref()) {
                Ok(png) => ClipboardContent::Png(png),
                Err(error) => ClipboardContent::Error(error),
            };
        }
    }

    match clipboard.get_text() {
        Ok(text) => ClipboardContent::Text(text),
        Err(_) => ClipboardContent::Text(String::new()),
    }
}

pub fn read_clipboard_into_session(image_state: &Arc<Mutex<SessionImageState>>) -> Value {
    match read_clipboard_unlocked() {
        ClipboardContent::Text(text) => json!({ "text": text }),
        ClipboardContent::Error(error) => json!({ "error": error }),
        ClipboardContent::Png(png) => {
            let Ok(mut st) = image_state.lock() else {
                return json!({ "error": "无法读取剪贴板或保存临时截图。" });
            };
            if st.closed {
                return json!({ "error": "终端已关闭。" });
            }
            let mut dir = st.directory.clone();
            let mut bytes = st.bytes;
            match save_session_png(&mut dir, &mut bytes, &png) {
                Ok(path) => {
                    st.directory = dir;
                    st.bytes = bytes;
                    json!({ "imagePath": path })
                }
                Err(error) => {
                    st.directory = dir;
                    json!({ "error": error })
                }
            }
        }
    }
}

pub fn cleanup_stale_image_dirs(max_age: Duration) {
    let Ok(entries) = fs::read_dir(std::env::temp_dir()) else {
        return;
    };
    let now = SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with(IMAGE_DIR_PREFIX) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        let age = meta
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok());
        if age.map(|d| d >= max_age).unwrap_or(false) {
            let _ = fs::remove_dir_all(path);
        }
    }
}

pub fn read_clipboard_for_session(
    image_directory: &mut Option<PathBuf>,
    image_bytes: &mut usize,
) -> Value {
    match read_clipboard_unlocked() {
        ClipboardContent::Text(text) => json!({ "text": text }),
        ClipboardContent::Error(error) => json!({ "error": error }),
        ClipboardContent::Png(png) => match save_session_png(image_directory, image_bytes, &png) {
            Ok(path) => json!({ "imagePath": path }),
            Err(error) => json!({ "error": error }),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_valid_png_and_enforces_limits() {
        let rgba = vec![255u8, 0, 0, 255, 0, 255, 0, 255];
        let png = encode_rgba_to_png(2, 1, &rgba).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");

        let mut dir = None;
        let mut bytes = 0usize;
        let saved = save_session_png(&mut dir, &mut bytes, &png).unwrap();
        assert!(std::path::Path::new(&saved).is_file());
        assert_eq!(bytes, png.len());

        let too_big = encode_rgba_to_png(5000, 5000, &[]);
        assert!(too_big.is_err());

        if let Some(d) = dir {
            let _ = fs::remove_dir_all(d);
        }
    }
}
