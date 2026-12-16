//! Remembers the main window's place and size, per display, in that display's points.
//!
//! tauri-plugin-window-state saves physical pixels, so a window saved on a 1x external display
//! came back at half its size on a 2x built-in one (even below the minimum size). Here the frame is
//! kept relative to the usable area (no menu bar, taskbar or Dock) of the display it was on, in
//! points, plus the edges it touched (top, bottom, left, right; the Dock or taskbar edge counts).
//! On restore it goes back to that display if it is there, else to the main display, fitted inside,
//! touching the same edges (stretching across when it touched both opposite ones).
//! Works on macOS, Windows and Linux; where the system hides window positions (Wayland) only the
//! size is kept and the system places the window.

use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{LogicalSize, Manager, Monitor, PhysicalPosition, Runtime, WebviewWindow, Window, WindowEvent};

const FILE: &str = "window.json";
const MIN_W: f64 = 980.0;
const MIN_H: f64 = 640.0;
/// How close (in points) to an edge counts as touching it. Windows puts snapped windows' invisible
/// resize borders about 7 points past the edge, so this is generous.
const SNAP: f64 = 12.0;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq)]
struct Edges {
    left: bool,
    right: bool,
    top: bool,
    bottom: bool,
}

/// The window's outer frame (title bar included) in points, relative to the top left of its
/// display's usable area. `placed` is false where the system gives no positions (Wayland).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Saved {
    #[serde(default)]
    display: Option<String>,
    #[serde(default)]
    placed: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    #[serde(default)]
    edges: Edges,
    #[serde(default)]
    maximized: bool,
}

#[derive(Default)]
struct Last(Mutex<Option<Saved>>);

/// A display's usable area in its own points.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Area {
    w: f64,
    h: f64,
}

/// One axis: start and length inside [0, len]. Touching both ends spans it; one end sticks to it;
/// neither keeps the old offset (pulled inside) on the same display, else centres.
fn axis(start: f64, size: f64, min: f64, len: f64, near: bool, far: bool, same: bool) -> (f64, f64) {
    let size = if near && far { len } else { size.max(min).min(len) };
    let start = if near {
        0.0
    } else if far {
        len - size
    } else if same {
        start.min(len - size).max(0.0)
    } else {
        (len - size) / 2.0
    };
    (start, size)
}

/// The frame on `area`; `same` when it is the display the frame was saved on. `chrome` is the
/// title bar height (the minimum size is for the content).
fn place(s: &Saved, area: Area, same: bool, chrome: f64) -> (f64, f64, f64, f64) {
    let e = s.edges;
    let (x, w) = axis(s.x, s.width, MIN_W, area.w, e.left, e.right, same);
    let (y, h) = axis(s.y, s.height, MIN_H + chrome, area.h, e.top, e.bottom, same);
    (x, y, w, h)
}

fn edges(area: Area, x: f64, y: f64, w: f64, h: f64) -> Edges {
    Edges {
        left: x.abs() <= SNAP,
        right: (area.w - (x + w)).abs() <= SNAP,
        top: y.abs() <= SNAP,
        bottom: (area.h - (y + h)).abs() <= SNAP,
    }
}

fn area_of(m: &Monitor) -> Area {
    let s = m.scale_factor();
    let r = m.work_area();
    Area { w: r.size.width as f64 / s, h: r.size.height as f64 / s }
}

fn path<R: Runtime, M: Manager<R>>(app: &M) -> Option<std::path::PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join(FILE))
}

/// Puts the main window back where it was. Call from setup; the window starts hidden and is shown here.
pub fn restore<R: Runtime>(app: &tauri::App<R>) {
    app.manage(Last::default());
    let Some(win) = app.get_webview_window("main") else { return };
    let saved = path(app)
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|b| serde_json::from_slice::<Saved>(&b).ok());
    if let Some(saved) = saved {
        place_window(&win, &saved);
    }
    let _ = win.show();
    record(&win.as_ref().window());
}

fn place_window<R: Runtime>(win: &WebviewWindow<R>, saved: &Saved) {
    let monitors = win.available_monitors().unwrap_or_default();
    let home = saved
        .display
        .as_ref()
        .and_then(|name| monitors.iter().find(|m| m.name() == Some(name)).cloned());
    let same = home.is_some();
    let target = home
        .or_else(|| win.primary_monitor().ok().flatten())
        .or_else(|| win.current_monitor().ok().flatten())
        .or_else(|| monitors.first().cloned());
    let chrome = match (win.scale_factor(), win.outer_size(), win.inner_size()) {
        (Ok(s), Ok(o), Ok(i)) => o.height.saturating_sub(i.height) as f64 / s,
        _ => 0.0,
    };
    let Some(m) = target else {
        // no display information (some Linux setups): keep the size, at least the minimum
        let _ = win.set_size(LogicalSize::new(saved.width.max(MIN_W), (saved.height - chrome).max(MIN_H)));
        return;
    };
    let (x, y, w, h) = place(saved, area_of(&m), same, chrome);
    if saved.placed {
        // move first, so the size below is read in the target display's scale (Windows, Linux)
        let s = m.scale_factor();
        let wa = m.work_area();
        let _ = win.set_position(PhysicalPosition::new(wa.position.x + (x * s).round() as i32, wa.position.y + (y * s).round() as i32));
    }
    let _ = win.set_size(LogicalSize::new(w, h - chrome));
    if saved.maximized {
        let _ = win.maximize();
    }
}

/// Keeps the latest frame as the window moves or resizes (a maximized window keeps its normal frame).
pub fn track<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    if matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_)) && window.label() == "main" {
        record(window);
    }
}

fn record<R: Runtime>(window: &Window<R>) {
    if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let Some(last) = window.try_state::<Last>() else { return };
    let mut last = last.0.lock().unwrap();
    if window.is_maximized().unwrap_or(false) {
        if let Some(l) = last.as_mut() {
            l.maximized = true;
        }
        return;
    }
    let monitor = window.current_monitor().ok().flatten();
    let s = monitor.as_ref().map(|m| m.scale_factor()).or_else(|| window.scale_factor().ok()).unwrap_or(1.0);
    let Ok(size) = window.outer_size() else { return };
    let (w, h) = (size.width as f64 / s, size.height as f64 / s);
    let mut saved = Saved { display: None, placed: false, x: 0.0, y: 0.0, width: w, height: h, edges: Edges::default(), maximized: false };
    if let (Some(m), Ok(pos)) = (monitor.as_ref(), window.outer_position()) {
        let wa = m.work_area();
        let (x, y) = ((pos.x - wa.position.x) as f64 / s, (pos.y - wa.position.y) as f64 / s);
        saved.display = m.name().cloned();
        saved.placed = true;
        saved.x = x;
        saved.y = y;
        saved.edges = edges(area_of(m), x, y, w, h);
    }
    *last = Some(saved);
}

/// Writes the frame to disk; call when the app exits.
pub fn save<R: Runtime>(app: &tauri::AppHandle<R>) {
    let Some(last) = app.try_state::<Last>().and_then(|l| l.0.lock().unwrap().clone()) else { return };
    let Some(p) = path(app) else { return };
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_vec_pretty(&last) {
        let _ = std::fs::write(p, json);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BUILTIN: Area = Area { w: 1512.0, h: 949.0 };
    const EXTERNAL: Area = Area { w: 2560.0, h: 1415.0 };

    fn frame(area: Area, x: f64, y: f64, width: f64, height: f64) -> Saved {
        Saved { display: Some("x".into()), placed: true, x, y, width, height, edges: edges(area, x, y, width, height), maximized: false }
    }

    #[test]
    fn keeps_a_frame_on_its_own_display() {
        let s = frame(EXTERNAL, 959.0, 130.0, 1322.0, 1100.0);
        assert_eq!(s.edges, Edges::default());
        assert_eq!(place(&s, EXTERNAL, true, 28.0), (959.0, 130.0, 1322.0, 1100.0));
    }

    #[test]
    fn top_and_bottom_on_the_external_stay_top_and_bottom_on_the_built_in() {
        let s = frame(EXTERNAL, 959.0, 0.0, 1322.0, 1415.0);
        assert_eq!(s.edges, Edges { top: true, bottom: true, ..Edges::default() });
        assert_eq!(place(&s, BUILTIN, false, 28.0), (95.0, 0.0, 1322.0, 949.0));
    }

    #[test]
    fn dock_side_stays_touched() {
        // Dock on the right: the usable area ends at the Dock, so touching it is the right edge
        let s = frame(EXTERNAL, 1488.0, 200.0, 1072.0, 900.0);
        assert_eq!(s.edges, Edges { right: true, ..Edges::default() });
        let (x, y, w, _) = place(&s, BUILTIN, false, 28.0);
        assert_eq!((x + w, w, y), (1512.0, 1072.0, 24.5));
    }

    #[test]
    fn windows_snap_borders_count_as_touching() {
        let s = frame(EXTERNAL, -7.0, 0.0, 1294.0, 1422.0);
        assert_eq!(s.edges, Edges { left: true, top: true, bottom: true, right: false });
    }

    #[test]
    fn all_four_edges_fill_the_display() {
        let s = frame(EXTERNAL, 0.0, 0.0, 2560.0, 1415.0);
        assert_eq!(place(&s, BUILTIN, false, 28.0), (0.0, 0.0, 1512.0, 949.0));
    }

    #[test]
    fn never_below_the_minimum_size_and_pulled_back_on_screen() {
        let s = frame(BUILTIN, 1000.0, 200.0, 661.0, 500.0);
        assert_eq!(place(&s, BUILTIN, true, 28.0), (532.0, 200.0, 980.0, 668.0));
    }
}
