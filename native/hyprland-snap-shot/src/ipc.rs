use crate::Result;
use serde::{Deserialize, Serialize};
use std::{
    io::{BufRead, BufReader, ErrorKind, Read, Write},
    os::unix::net::UnixStream,
    path::PathBuf,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn valid(&self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|n| n.is_finite() && n.abs() < 100_000.0)
            && self.width > 0.0
            && self.height > 0.0
    }
    pub fn intersects(&self, other: Self) -> bool {
        self.x < other.x + other.width
            && self.x + self.width > other.x
            && self.y < other.y + other.height
            && self.y + self.height > other.y
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Window {
    pub address: String,
    pub pid: u32,
    pub title: String,
    pub class: String,
    pub at: [i32; 2],
    pub size: [i32; 2],
    pub mapped: bool,
    pub hidden: bool,
}
impl Window {
    pub fn address(&self) -> Result<u64> {
        let address = self
            .address
            .strip_prefix("0x")
            .ok_or("Invalid Hyprland window address")?;
        Ok(u64::from_str_radix(address, 16)?)
    }
    pub fn bounds(&self) -> Rect {
        Rect {
            x: self.at[0].into(),
            y: self.at[1].into(),
            width: self.size[0].into(),
            height: self.size[1].into(),
        }
    }
    pub fn metadata(&self) -> serde_json::Value {
        serde_json::json!({"title": self.title, "appName": self.class, "appIdentifier": self.class,
            "processId": self.pid, "bounds": self.bounds(), "clientBounds": self.bounds()})
    }
    /// Same window, geometry and state; only a CLI title spinner may differ.
    pub fn matches_after_capture(&self, current: &Self) -> bool {
        self.address == current.address
            && self.pid == current.pid
            && self.class == current.class
            && self.at == current.at
            && self.size == current.size
            && self.mapped == current.mapped
            && self.hidden == current.hidden
            && capture_title(&self.title) == capture_title(&current.title)
    }
}

/// Match the same leading CLI spinner accepted by the Wayland AT-SPI window matcher.
fn capture_title(title: &str) -> &str {
    let mut chars = title.chars();
    if matches!(
        chars.next(),
        Some('⠋' | '⠙' | '⠹' | '⠸' | '⠼' | '⠴' | '⠦' | '⠧' | '⠇' | '⠏')
    ) && chars.clone().next().is_some_and(char::is_whitespace)
    {
        let label = chars.as_str().trim_start();
        if !label.is_empty() {
            return label;
        }
    }
    title
}

pub fn session_directory() -> Result<PathBuf> {
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default();
    if !desktop
        .split(':')
        .any(|name| name.eq_ignore_ascii_case("hyprland"))
        || std::env::var_os("FLATPAK_ID").is_some()
        || std::env::var_os("SNAP").is_some()
    {
        return Err("Window capture requires a native Hyprland session.".into());
    }
    let runtime = PathBuf::from(std::env::var("XDG_RUNTIME_DIR")?);
    let instance = std::env::var("HYPRLAND_INSTANCE_SIGNATURE")?;
    if !runtime.is_absolute()
        || instance.is_empty()
        || !instance
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("Invalid Hyprland session environment.".into());
    }
    Ok(runtime.join("hypr").join(instance))
}

pub fn request(command: &str) -> Result<String> {
    let mut socket = UnixStream::connect(session_directory()?.join(".socket.sock"))?;
    socket.set_read_timeout(Some(Duration::from_secs(2)))?;
    socket.set_write_timeout(Some(Duration::from_secs(2)))?;
    socket.write_all(command.as_bytes())?;
    let mut reply = String::new();
    socket
        .take(4 * 1024 * 1024 + 1)
        .read_to_string(&mut reply)?;
    if reply.len() > 4 * 1024 * 1024 {
        return Err("Oversized Hyprland reply.".into());
    }
    Ok(reply)
}

pub fn ensure_unlocked() -> Result<()> {
    // Fail closed on unsupported/unknown replies too; never capture through a lock screen.
    #[derive(Deserialize)]
    struct LockState {
        locked: bool,
    }
    if serde_json::from_str::<LockState>(&request("j/locked")?)?.locked {
        return Err("Unlock your Hyprland session before capturing a window.".into());
    }
    Ok(())
}

pub fn animations_enabled() -> bool {
    // Electron handles the standard reduced-motion setting; also honor Hyprland's own switch.
    request("j/getoption animations:enabled")
        .ok()
        .and_then(|reply| serde_json::from_str::<serde_json::Value>(&reply).ok())
        .and_then(|value| value.get("int").and_then(serde_json::Value::as_i64))
        != Some(0)
}
pub fn windows() -> Result<Vec<Window>> {
    Ok(serde_json::from_str(&request("j/clients")?)?)
}
pub fn active_window() -> Result<Window> {
    let window: Window = serde_json::from_str(&request("j/activewindow")?)
        .map_err(|_| "Hyprland has no active window to capture.")?;
    if !window.mapped || window.hidden || !window.bounds().valid() || window.pid == 0 {
        return Err("Hyprland has no visible active window to capture.".into());
    }
    Ok(window)
}
pub fn destination(windows: Vec<Window>, pid: u32, title: &str) -> Result<Option<Window>> {
    let mut matches = windows
        .into_iter()
        .filter(|w| w.pid == pid && w.title == title && w.mapped && !w.hidden);
    let found = matches.next();
    if matches.next().is_some() {
        return Err("More than one Onicode window matches the capture destination.".into());
    }
    Ok(found)
}

pub fn activate(pid: u32, title: &str) -> Result<()> {
    // Subscribe before looking up a newly mapped Onicode window, so no map/title event is missed.
    let socket = UnixStream::connect(session_directory()?.join(".socket2.sock"))?;
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut events = BufReader::new(socket);
    loop {
        ensure_unlocked()?;
        if let Some(window) = destination(windows()?, pid, title)? {
            let address = window.address()?;
            let lua = format!("/dispatch hl.dsp.focus({{ window = \"address:0x{address:x}\" }})");
            if request(&lua)?.trim() != "ok"
                && request(&format!("/dispatch focuswindow address:0x{address:x}"))?.trim() != "ok"
            {
                return Err("Hyprland could not focus Onicode.".into());
            }
            return Ok(());
        }
        next_event(&mut events, deadline)?;
    }
}

/// Waits for one Hyprland event, or explains that Onicode never appeared before `deadline`.
fn next_event(events: &mut BufReader<UnixStream>, deadline: Instant) -> Result<()> {
    let not_visible = "Onicode did not become visible.";
    let left = deadline.checked_duration_since(Instant::now());
    events.get_ref().set_read_timeout(Some(
        left.filter(|left| !left.is_zero()).ok_or(not_visible)?,
    ))?;
    let mut event = Vec::new();
    let read = events.by_ref().take(8193).read_until(b'\n', &mut event);
    // The read timeout ends at the deadline, and Linux reports its expiry as WouldBlock.
    if read
        .as_ref()
        .is_err_and(|error| matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut))
    {
        return Err(not_visible.into());
    }
    if read? == 0 || event.len() > 8192 {
        return Err("Hyprland's event stream closed or returned an invalid event.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn window(pid: u32, title: &str) -> Window {
        Window {
            address: "0x123456789abcdef".into(),
            pid,
            title: title.into(),
            class: "onicode".into(),
            at: [-1920, 20],
            size: [1000, 800],
            mapped: true,
            hidden: false,
        }
    }
    #[test]
    fn address_preserves_upper_bits() {
        assert_eq!(window(1, "t").address().unwrap(), 0x123456789abcdef);
    }
    #[test]
    fn destination_requires_unique_process_and_title() {
        assert!(
            destination(vec![window(2, "Onicode")], 1, "Onicode")
                .unwrap()
                .is_none()
        );
        assert!(
            destination(vec![window(1, "other")], 1, "Onicode")
                .unwrap()
                .is_none()
        );
        assert!(
            destination(
                vec![window(1, "Onicode"), window(1, "Onicode")],
                1,
                "Onicode"
            )
            .is_err()
        );
        assert!(
            destination(
                vec![window(2, "Onicode"), window(1, "Onicode")],
                1,
                "Onicode"
            )
            .unwrap()
            .is_some()
        );
    }
    #[test]
    fn event_wait_explains_an_activation_timeout() {
        let (socket, mut hyprland) = UnixStream::pair().unwrap();
        // A quiet socket reports the same WouldBlock as an expired read timeout, without waiting.
        socket.set_nonblocking(true).unwrap();
        let mut events = BufReader::new(socket);
        let deadline = Instant::now() + Duration::from_secs(3);
        assert_eq!(
            next_event(&mut events, deadline).unwrap_err().to_string(),
            "Onicode did not become visible."
        );
        hyprland
            .write_all(b"openwindow>>1,1,onicode,Onicode\n")
            .unwrap();
        assert!(next_event(&mut events, deadline).is_ok());
        drop(hyprland);
        assert_eq!(
            next_event(&mut events, deadline).unwrap_err().to_string(),
            "Hyprland's event stream closed or returned an invalid event."
        );
    }
    #[test]
    fn rectangles_accept_negative_origins_not_invalid_sizes() {
        assert!(window(1, "t").bounds().valid());
        assert!(
            !Rect {
                x: 0.,
                y: 0.,
                width: f64::NAN,
                height: 10.
            }
            .valid()
        );
        assert!(
            !Rect {
                x: 0.,
                y: 0.,
                width: 0.,
                height: 10.
            }
            .valid()
        );
    }
    #[test]
    fn fuzz_rect_window_address_and_capture_title_invariants() {
        let mut state = 0x2026_1204_u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };

        let coords = [
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            -100_000.0,
            -1920.0,
            0.0,
            1.0,
            640.0,
            99_999.0,
            100_000.0,
        ];
        for _ in 0..256 {
            let a = Rect {
                x: coords[(next() as usize) % coords.len()],
                y: coords[(next() as usize) % coords.len()],
                width: coords[(next() as usize) % coords.len()],
                height: coords[(next() as usize) % coords.len()],
            };
            let b = Rect {
                x: coords[(next() as usize) % coords.len()],
                y: coords[(next() as usize) % coords.len()],
                width: coords[(next() as usize) % coords.len()],
                height: coords[(next() as usize) % coords.len()],
            };
            if a.valid() {
                assert!(a.intersects(a));
            }
            if a.valid() && b.valid() {
                assert_eq!(a.intersects(b), b.intersects(a));
            }
        }

        for (raw, expected) in [
            ("0x0", Some(0_u64)),
            ("0xffffffffffffffff", Some(u64::MAX)),
            ("0x10000000000000000", None),
            ("1234", None),
            ("0x", None),
            ("0xzzzz", None),
            ("", None),
        ] {
            let mut win = window(1, "Onicode");
            win.address = raw.into();
            assert_eq!(win.address().ok(), expected);
        }

        for title in ["", "⠋", "⠋ ", "⠋ Working", "⠇  Done", "Plain Title"] {
            let once = capture_title(title);
            assert_eq!(capture_title(once), once);
        }
    }
}
