//! One-shot KWin adapter. The installed executable, not Electron or the AppImage
//! mount, is the identity authorized by KDE's desktop-entry permission check.
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::OpenOptions,
    io::{Read, Write},
    os::{fd::AsFd, unix::net::UnixStream},
    path::Path,
    time::Duration,
};
use zbus::{Connection, Fd, OwnedVariant, Proxy, Variant, connection::Builder};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const SCREENSHOT: &str = "org.kde.KWin.ScreenShot2";
const MAX_BYTES: usize = 128 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(5);

mod feedback;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Window {
    id: String,
    title: String,
    app_name: String,
    app_identifier: String,
    process_id: u32,
    bounds: Bounds,
    client_bounds: Bounds,
}

impl Window {
    fn matches_after_capture(&self, current: &Self) -> bool {
        self.id == current.id
            && self.process_id == current.process_id
            && self.app_identifier == current.app_identifier
            && self.app_name == current.app_name
            && self.bounds == current.bounds
            && self.client_bounds == current.client_bounds
            && capture_title(&self.title) == capture_title(&current.title)
    }
}

/// Match the same leading CLI spinner accepted by the Wayland AT-SPI window matcher.
fn capture_title(title: &str) -> &str {
    let title = title.trim();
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

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
struct Bounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

const REPLY: &str = "/dev/onicode/KdeCapture";

/// KWin's bus name and the channel of the script call in flight. `None` between calls.
#[derive(Default)]
struct ScriptReply(Option<(String, async_channel::Sender<String>)>);
#[zbus::interface(name = "dev.onicode.KdeCapture")]
impl ScriptReply {
    fn reply(
        &self,
        value: &str,
        #[zbus(header)] header: zbus::message::Header<'_>,
    ) -> zbus::fdo::Result<()> {
        let Some((owner, result)) = &self.0 else {
            return Err(zbus::fdo::Error::AccessDenied(
                "No script is running".into(),
            ));
        };
        if header.sender().map(|name| name.as_str()) != Some(owner.as_str()) {
            return Err(zbus::fdo::Error::AccessDenied("Not KWin".into()));
        }
        if value.len() > 64 * 1024 {
            return Err(zbus::fdo::Error::InvalidArgs(
                "Oversized window metadata".into(),
            ));
        }
        let _ = result.try_send(value.to_owned());
        Ok(())
    }
}

/// Serves the reply object from the start, so zbus waits for its method-call listener.
/// A listener started after connecting can miss the first call from KWin.
async fn connect(builder: Builder<'_>) -> zbus::Result<Connection> {
    builder
        .method_timeout(DEADLINE)
        .serve_at(REPLY, ScriptReply::default())
        .build()
        .await
}

/// Fails with std's `recv_timeout` text, which the desktop app can show to users.
async fn within<T>(duration: Duration, future: impl Future<Output = T>) -> Result<T> {
    zruntime::SharedRuntime::current()?
        .timeout(duration, future)
        .await
        .map_err(|_| "timed out waiting on channel".into())
}

/// Scripts exist only for this operation. Unload even when evaluation/callback fails.
async fn script(connection: &Connection, directory: &Path, body: &str) -> Result<String> {
    let dbus = zbus::fdo::DBusProxy::new(connection).await?;
    let owner = dbus
        .get_name_owner("org.kde.KWin".try_into()?)
        .await?
        .to_string();
    let (send, receive) = async_channel::bounded(1);
    let reply = connection
        .object_server()
        .interface::<_, ScriptReply>(REPLY)
        .await?;
    reply.get_mut().await.0 = Some((owner, send));
    let path = directory.join("window.js");
    let name = format!("oni-capture-{}", std::process::id());
    let destination = serde_json::to_string(
        connection
            .unique_name()
            .ok_or("Missing bus identity")?
            .as_str(),
    )?;
    let source = format!(
        "function reply(value) {{ callDBus({destination}, '/dev/onicode/KdeCapture', 'dev.onicode.KdeCapture', 'Reply', JSON.stringify(value)); }}\ntry {{ {body} }} catch (error) {{ reply({{error: String(error)}}); }}"
    );
    std::fs::write(&path, source)?;
    let scripting = Proxy::new(
        connection,
        "org.kde.KWin",
        "/Scripting",
        "org.kde.kwin.Scripting",
    )
    .await?;
    let result = async {
        let id: i32 = scripting
            .call(
                "loadScript",
                &(path.to_str().ok_or("Invalid script path")?, &name),
            )
            .await?;
        if id < 0 {
            return Err("KWin could not load the capture helper script".into());
        }
        let result = async {
            let object = format!("/Scripting/Script{id}");
            let loaded = Proxy::new(
                connection,
                "org.kde.KWin",
                object.as_str(),
                "org.kde.kwin.Script",
            )
            .await?;
            let _: () = loaded.call("run", &()).await?;
            Ok(within(DEADLINE, receive.recv()).await??)
        }
        .await;
        let _: zbus::Result<bool> = scripting.call("unloadScript", &(&name,)).await;
        result
    }
    .await;
    reply.get_mut().await.0 = None;
    let _ = std::fs::remove_file(path);
    result
}

async fn window(
    connection: &Connection,
    directory: &Path,
    id: Option<&str>,
) -> Result<Option<Window>> {
    let selector = match id {
        Some(id) => format!(
            "workspace.windowList().find(w => String(w.internalId) === {})",
            serde_json::to_string(id)?
        ),
        None => "workspace.activeWindow".into(),
    };
    let value = script(
        connection,
        directory,
        &format!(
            "function bounds(rect) {{ return {{ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }}; }}
             const w = {selector}; reply(!w ? null : {{ id: String(w.internalId), title: w.caption, appName: w.resourceClass || w.desktopFileName || 'Application', appIdentifier: w.desktopFileName || w.resourceClass || '', processId: w.pid, bounds: bounds(w.frameGeometry), clientBounds: bounds(w.clientGeometry) }});"
        ),
    )
    .await?;
    Ok(serde_json::from_str(&value)?)
}

async fn screenshot_proxy(connection: &Connection) -> zbus::Result<Proxy<'_>> {
    Proxy::new(
        connection,
        SCREENSHOT,
        "/org/kde/KWin/ScreenShot2",
        SCREENSHOT,
    )
    .await
}

/// InvalidWindow follows the authorization check and cannot produce a screenshot.
async fn check(connection: &Connection) -> Result<()> {
    let proxy = screenshot_proxy(connection).await?;
    if proxy.get_property::<u32>("Version").await? < 2 {
        return Err("KDE's screenshot API is too old".into());
    }
    let sink = OpenOptions::new().write(true).open("/dev/null")?;
    let reply: zbus::Result<HashMap<String, OwnedVariant>> = proxy
        .call(
            "CaptureWindow",
            &(
                "oni-permission-check-not-a-window",
                HashMap::<&str, Variant<'_>>::new(),
                Fd::from(sink.as_fd()),
            ),
        )
        .await;
    match reply {
        Err(zbus::Error::MethodError(name, _, _))
            if name.as_str() == "org.kde.KWin.ScreenShot2.Error.InvalidWindow" =>
        {
            Ok(())
        }
        Err(error) => Err(error.into()),
        Ok(_) => Err("KWin returned an unexpected permission-check result".into()),
    }
}

fn uint(metadata: &HashMap<String, OwnedVariant>, key: &str) -> Result<usize> {
    Ok(u32::try_from(
        metadata
            .get(key)
            .ok_or_else(|| format!("Missing screenshot {key}"))?,
    )? as usize)
}

/// KWin supplies Qt ARGB32/RGB32 or RGBA8888 pixels. Refuse unknown formats.
fn rgba(raw: &[u8], width: usize, height: usize, stride: usize, format: usize) -> Result<Vec<u8>> {
    let row = width
        .checked_mul(4)
        .ok_or("Invalid screenshot dimensions")?;
    let bytes = stride
        .checked_mul(height)
        .ok_or("Invalid screenshot dimensions")?;
    if width == 0 || height == 0 || stride < row || bytes > MAX_BYTES || raw.len() != bytes {
        return Err("Invalid or oversized screenshot dimensions".into());
    }
    if ![4, 5, 6, 17, 18].contains(&format) {
        return Err("Unsupported KDE screenshot pixel format".into());
    }
    let mut output = Vec::with_capacity(row * height);
    for y in 0..height {
        for pixel in raw[y * stride..y * stride + row].as_chunks::<4>().0 {
            let (r, g, b, a) = if format >= 17 {
                (pixel[0], pixel[1], pixel[2], pixel[3])
            } else {
                let argb = u32::from_ne_bytes(*pixel);
                (
                    (argb >> 16) as u8,
                    (argb >> 8) as u8,
                    argb as u8,
                    if format == 4 { 255 } else { (argb >> 24) as u8 },
                )
            };
            let straight = |v: u8| {
                if a == 0 {
                    0
                } else {
                    ((v as u32 * 255 + a as u32 / 2) / a as u32).min(255) as u8
                }
            };
            if format == 6 || format == 18 {
                output.extend_from_slice(&[straight(r), straight(g), straight(b), a]);
            } else {
                output.extend_from_slice(&[r, g, b, a]);
            }
        }
    }
    Ok(output)
}

/// The desktop app rejects larger capture PNGs (`linuxCaptureSession.ts`).
const MAX_PNG_BYTES: usize = 32 * 1024 * 1024;

/// Level 6 dominated capture time, so encode at the much faster level 2 and fall back
/// to level 6 only when level 2's slightly larger output would be rejected.
fn encode_png(rgba: &[u8], width: u32, height: u32, limit: usize) -> Result<Vec<u8>> {
    for level in [2, 6] {
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_deflate_compression(png::DeflateCompression::Level(level));
        encoder.write_header()?.write_image_data(rgba)?;
        if png.len() <= limit {
            return Ok(png);
        }
    }
    Err("Screenshot too large".into())
}

async fn capture(connection: &Connection, directory: &Path) -> Result<Option<Window>> {
    // Lack of scripting only loses identity/text; never guess which app was captured.
    let before = window(connection, directory, None).await.ok().flatten();
    let proxy = screenshot_proxy(connection).await?;
    let (mut reader, writer) = UnixStream::pair()?;
    reader.set_read_timeout(Some(DEADLINE))?;
    let options = HashMap::from([
        ("include-decoration", Variant::from(true)),
        ("include-shadow", Variant::from(false)),
        ("include-cursor", Variant::from(false)),
        ("native-resolution", Variant::from(true)),
    ]);
    let metadata: HashMap<String, OwnedVariant> = if let Some(window) = &before {
        proxy
            .call(
                "CaptureWindow",
                &(&window.id, options, Fd::from(writer.as_fd())),
            )
            .await?
    } else {
        proxy
            .call("CaptureActiveWindow", &(options, Fd::from(writer.as_fd())))
            .await?
    };
    drop(writer);
    if <&str>::try_from(metadata.get("type").ok_or("Missing screenshot type")?)? != "raw" {
        return Err("Unsupported KDE screenshot type".into());
    }
    let width = uint(&metadata, "width")?;
    let height = uint(&metadata, "height")?;
    let stride = metadata
        .get("stride")
        .map(|_| uint(&metadata, "stride"))
        .transpose()?
        .unwrap_or(width.checked_mul(4).ok_or("Invalid width")?);
    let bytes = stride
        .checked_mul(height)
        .filter(|bytes| *bytes <= MAX_BYTES)
        .ok_or("Screenshot too large")?;
    let mut raw = vec![0; bytes];
    reader.read_exact(&mut raw)?;
    let pixels = rgba(&raw, width, height, stride, uint(&metadata, "format")?)?;
    let png = encode_png(&pixels, width as u32, height as u32, MAX_PNG_BYTES)?;
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(directory.join("capture.png"))?
        .write_all(&png)?;
    let Some(before) = before else {
        return Ok(None);
    };
    let current = window(connection, directory, Some(&before.id))
        .await
        .ok()
        .flatten();
    Ok(current
        .is_some_and(|current| before.matches_after_capture(&current))
        .then_some(before))
}

async fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let connection = connect(Builder::session()).await?;
    match args.get(1).map(String::as_str) {
        Some("check") => {
            check(&connection).await?;
            println!(
                "{}",
                serde_json::json!({"ready": true, "feedbackAvailable": feedback::supported(&connection).await})
            );
        }
        Some("capture") if args.len() == 3 => {
            let window = capture(&connection, Path::new(&args[2])).await?;
            println!("{}", serde_json::json!({"window": window}));
        }
        Some("feedback") if args.len() == 4 => {
            feedback::run(&connection, Path::new(&args[2]), &args[3]).await?;
        }
        Some("activate") if args.len() == 5 => {
            let pid: u32 = args[3].parse()?;
            let title = serde_json::to_string(&args[4])?;
            let value = script(
                &connection,
                Path::new(&args[2]),
                &format!(
                    "const targetPid = {pid}; const targetTitle = {title};\n{}",
                    include_str!("activate.js")
                ),
            )
            .await?;
            if serde_json::from_str::<serde_json::Value>(&value)?["activated"] != true {
                return Err("KDE could not identify the Onicode window to activate".into());
            }
            println!("{{\"activated\":true}}");
        }
        _ => {
            return Err(
                "Expected check, capture <directory>, feedback <directory> <options>, or activate <directory> <pid> <title>"
                    .into(),
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod transport_tests;

fn main() {
    if let Err(error) = zbus::block_on(run()) {
        let _ = writeln!(std::io::stderr(), "{error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window() -> Window {
        Window {
            id: "{window-1}".into(),
            title: "⠋ Document".into(),
            app_name: "Editor".into(),
            app_identifier: "editor".into(),
            process_id: 123,
            bounds: Bounds {
                x: 0,
                y: 0,
                width: 800,
                height: 600,
            },
            client_bounds: Bounds {
                x: 0,
                y: 29,
                width: 800,
                height: 571,
            },
        }
    }

    #[test]
    fn accepts_only_a_leading_cli_spinner_with_a_nonempty_label() {
        let before = window();
        for title in [
            "⠋ Document",
            "⠙ Document",
            "⠹ Document",
            "⠸ Document",
            "⠼ Document",
            "⠴ Document",
            "⠦ Document",
            "⠧ Document",
            "⠇ Document",
            "⠏ Document",
            "Document",
        ] {
            let mut after = before.clone();
            after.title = title.into();
            assert!(before.matches_after_capture(&after), "{title}");
            assert!(after.matches_after_capture(&before), "{title}");
        }
        for title in ["⠙ Other", "⠙Document", "⠁ Document", "Document ⠙", "⠙", ""] {
            let mut after = before.clone();
            after.title = title.into();
            assert!(!before.matches_after_capture(&after), "{title}");
        }
        assert_ne!(capture_title("⠋"), capture_title("⠙"));
    }

    #[test]
    fn spinner_normalization_does_not_weaken_window_identity_checks() {
        let before = window();
        for field in [
            "id",
            "process_id",
            "app_identifier",
            "app_name",
            "bounds",
            "client_bounds",
        ] {
            let mut after = before.clone();
            after.title = "⠙ Document".into();
            match field {
                "id" => after.id = "{window-2}".into(),
                "process_id" => after.process_id = 456,
                "app_identifier" => after.app_identifier = "other".into(),
                "app_name" => after.app_name = "Other".into(),
                "bounds" => after.bounds.width = 400,
                "client_bounds" => after.client_bounds.height = 500,
                _ => unreachable!(),
            }
            assert!(!before.matches_after_capture(&after), "{field}");
        }
    }

    #[test]
    fn falls_back_to_smaller_png_when_fast_encode_exceeds_limit() {
        let (width, height) = (256, 256);
        let rgba: Vec<u8> = (0..width * height * 4)
            .map(|i| (((i / 4) % 251) ^ (i % 7)) as u8)
            .collect();
        let decode = |png: &[u8]| {
            let mut reader = png::Decoder::new(std::io::Cursor::new(png))
                .read_info()
                .unwrap();
            let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
            reader.next_frame(&mut pixels).unwrap();
            pixels
        };
        let fast = encode_png(&rgba, width, height, usize::MAX).unwrap();
        let fallback = encode_png(&rgba, width, height, fast.len() - 1).unwrap();
        assert!(fallback.len() < fast.len());
        assert_eq!(decode(&fast), rgba);
        assert_eq!(decode(&fallback), rgba);
        assert!(encode_png(&rgba, width, height, fallback.len() - 1).is_err());
    }

    #[test]
    fn decodes_native_argb_and_row_padding() {
        let raw = [0xff112233_u32.to_ne_bytes(), [0; 4]].concat();
        assert_eq!(rgba(&raw, 1, 1, 8, 5).unwrap(), [0x11, 0x22, 0x33, 255]);
    }
    #[test]
    fn unpremultiplies_transparency() {
        assert_eq!(
            rgba(&[64, 32, 16, 128], 1, 1, 4, 18).unwrap(),
            [128, 64, 32, 128]
        );
        assert_eq!(rgba(&[0, 0, 0, 0], 1, 1, 4, 18).unwrap(), [0, 0, 0, 0]);
    }
    #[test]
    fn rejects_invalid_dimensions_truncation_and_formats() {
        for (width, height, stride, format) in [
            (0, 1, 4, 5),
            (2, 1, 4, 5),
            (1, 2, 4, 5),
            (1, 1, 4, 99),
            (usize::MAX, 1, 4, 5),
        ] {
            assert!(rgba(&[0; 4], width, height, stride, format).is_err());
        }
    }

    #[test]
    fn fuzz_rgba_and_capture_title_enforce_bounds_without_panicking() {
        let mut state = 0x2026_1204_u64;
        let mut next = || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };

        let boundary_dims = [0_usize, 1, 2, 7, 16, usize::MAX / 4, usize::MAX];
        for _ in 0..512 {
            let width = boundary_dims[(next() as usize) % boundary_dims.len()];
            let height = boundary_dims[(next() as usize) % boundary_dims.len()];
            let stride = match next() % 4 {
                0 => 0,
                1 => width.saturating_mul(4),
                2 => width.saturating_mul(4).saturating_add(8),
                _ => (next() as usize) % 128,
            };
            let format = (next() as usize) % 32;
            let raw_len = (next() as usize) % 512;
            let raw: Vec<u8> = (0..raw_len).map(|_| (next() & 0xff) as u8).collect();
            if let Ok(decoded) = rgba(&raw, width, height, stride, format) {
                assert_eq!(decoded.len(), width * height * 4);
            }
        }

        for title in [
            "",
            "⠋",
            "⠋ ",
            "⠋ Building",
            "⠙   Running tests",
            "Onicode 🚀",
            "⠹\tTab title",
        ] {
            let once = capture_title(title);
            let twice = capture_title(once);
            assert_eq!(once, twice);
            assert!(once.len() <= title.len());
        }
    }
}
