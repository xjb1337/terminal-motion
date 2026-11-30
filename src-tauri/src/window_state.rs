use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            width: 1320,
            height: 860,
            maximized: false,
            x: None,
            y: None,
        }
    }
}

pub fn valid_window_coord(v: i32) -> bool {
    (-10_000..=10_000).contains(&v)
}

pub fn window_state_path() -> PathBuf {
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    base.join("Terminal Motion").join("window-state.json")
}

pub fn read_window_state() -> WindowState {
    let path = window_state_path();
    let Ok(raw) = fs::read_to_string(path) else {
        return WindowState::default();
    };
    let Ok(parsed) = serde_json::from_str::<WindowState>(&raw) else {
        return WindowState::default();
    };
    let width = if (820..=3840).contains(&parsed.width) {
        parsed.width
    } else {
        1320
    };
    let height = if (620..=2160).contains(&parsed.height) {
        parsed.height
    } else {
        860
    };
    let (x, y) = match (parsed.x, parsed.y) {
        (Some(px), Some(py)) if valid_window_coord(px) && valid_window_coord(py) => {
            (Some(px), Some(py))
        }
        _ => (None, None),
    };
    WindowState {
        width,
        height,
        maximized: parsed.maximized,
        x,
        y,
    }
}

pub fn save_window_state(state: &WindowState) {
    let path = window_state_path();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string(state) {
        let _ = fs::write(path, json);
    }
}

#[cfg(windows)]
pub fn apply_windows_theme(window: &tauri::WebviewWindow, dark: bool) {
    use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_USE_IMMERSIVE_DARK_MODE};

    if let Ok(hwnd) = window.hwnd() {
        let hwnd = hwnd.0;
        let dark_flag: i32 = if dark { 1 } else { 0 };
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
                (&dark_flag as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
        }
    }
}

#[cfg(not(windows))]
pub fn apply_windows_theme(_window: &tauri::WebviewWindow, _dark: bool) {}

#[cfg(windows)]
pub fn apply_windows_backdrop(window: &tauri::WebviewWindow, glass: bool) -> bool {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMSBT_MAINWINDOW, DWMSBT_NONE,
        DWMWA_SYSTEMBACKDROP_TYPE,
    };
    use windows_sys::Win32::UI::Controls::MARGINS;

    let Ok(hwnd) = window.hwnd() else {
        return false;
    };
    let hwnd = hwnd.0;

    if glass {
        let extend = MARGINS {
            cxLeftWidth: -1,
            cxRightWidth: -1,
            cyTopHeight: -1,
            cyBottomHeight: -1,
        };
        let reset = MARGINS {
            cxLeftWidth: 0,
            cxRightWidth: 0,
            cyTopHeight: 0,
            cyBottomHeight: 0,
        };
        let backdrop: i32 = DWMSBT_MAINWINDOW;
        unsafe {
            let hr_margins = DwmExtendFrameIntoClientArea(hwnd, &extend);
            if hr_margins != 0 {
                return false;
            }
            let hr_backdrop = DwmSetWindowAttribute(
                hwnd,
                DWMWA_SYSTEMBACKDROP_TYPE as u32,
                (&backdrop as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
            if hr_backdrop != 0 {
                let _ = DwmExtendFrameIntoClientArea(hwnd, &reset);
                return false;
            }
        }
        true
    } else {
        let backdrop: i32 = DWMSBT_NONE;
        let reset = MARGINS {
            cxLeftWidth: 0,
            cxRightWidth: 0,
            cyTopHeight: 0,
            cyBottomHeight: 0,
        };
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_SYSTEMBACKDROP_TYPE as u32,
                (&backdrop as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
            let _ = DwmExtendFrameIntoClientArea(hwnd, &reset);
        }
        false
    }
}

#[cfg(not(windows))]
pub fn apply_windows_backdrop(_window: &tauri::WebviewWindow, _glass: bool) -> bool {
    false
}

#[cfg(windows)]
pub fn apply_windows_styling(window: &tauri::WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };

    apply_windows_theme(window, true);
    if let Ok(hwnd) = window.hwnd() {
        let hwnd = hwnd.0;
        let corner: i32 = DWMWCP_ROUND;
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                (&corner as *const i32).cast(),
                std::mem::size_of::<i32>() as u32,
            );
        }
    }
    let _ = apply_windows_backdrop(window, true);
}

#[cfg(not(windows))]
pub fn apply_windows_styling(_window: &tauri::WebviewWindow) {}
