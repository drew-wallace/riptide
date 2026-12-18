use std::io::{self, Read, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::protocol::PlayerState;

/// Public Discord Application ID for Riptide (registered in the Discord Developer Portal).
pub const DISCORD_CLIENT_ID: &str = "1583378658326749250";

const OP_HANDSHAKE: u32 = 0;
const OP_FRAME: u32 = 1;
const OP_CLOSE: u32 = 2;
const OP_PING: u32 = 3;
const OP_PONG: u32 = 4;

const MAX_IPC_FRAME_BYTES: usize = 1024 * 1024;
const RECONNECT_INTERVAL: Duration = Duration::from_secs(10);
const MIN_SEND_INTERVAL: Duration = Duration::from_millis(1500);
const SEEK_DRIFT_SECS: i64 = 3;

/// Controls which text Discord shows in compact member-list / profile status lines
/// ("Listening to <...>").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DiscordStatusDisplay {
    /// "Listening to Riptide" (application name).
    #[default]
    AppName,
    /// "Listening to <Artist>" (activity `state`).
    Artist,
    /// "Listening to <Track>" (activity `details`).
    Track,
}

impl DiscordStatusDisplay {
    pub fn as_discord_value(self) -> u8 {
        match self {
            DiscordStatusDisplay::AppName => 0,
            DiscordStatusDisplay::Artist => 1,
            DiscordStatusDisplay::Track => 2,
        }
    }
}

/// Live connection state of the background Discord IPC worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum DiscordConnectionState {
    Disabled = 0,
    WaitingForDiscord = 1,
    Connected = 2,
}

impl DiscordConnectionState {
    fn from_u8(v: u8) -> Self {
        match v {
            1 => DiscordConnectionState::WaitingForDiscord,
            2 => DiscordConnectionState::Connected,
            _ => DiscordConnectionState::Disabled,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            DiscordConnectionState::Disabled => "Disabled",
            DiscordConnectionState::WaitingForDiscord => "Waiting for Discord",
            DiscordConnectionState::Connected => "Connected to Discord",
        }
    }
}

/// User-configurable Discord Rich Presence options pushed into the background worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiscordRpcConfig {
    pub enabled: bool,
    pub show_when_paused: bool,
    pub show_button: bool,
    pub status_display: DiscordStatusDisplay,
}

impl Default for DiscordRpcConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            show_when_paused: false,
            show_button: true,
            status_display: DiscordStatusDisplay::AppName,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
struct PlaybackSnapshot {
    has_media: bool,
    title: String,
    artist: String,
    album: String,
    video_id: Option<String>,
    artwork_url: Option<String>,
    is_playing: bool,
    current_time: f64,
    duration: f64,
}

impl From<&PlayerState> for PlaybackSnapshot {
    fn from(p: &PlayerState) -> Self {
        Self {
            has_media: p.has_media,
            title: p.title.clone(),
            artist: p.artist.clone(),
            album: p.album.clone(),
            video_id: p.video_id.clone(),
            artwork_url: p.artwork_url.clone(),
            is_playing: p.is_playing,
            current_time: p.current_time,
            duration: p.duration,
        }
    }
}

enum RpcCommand {
    SyncPlayer(PlaybackSnapshot),
    UpdateConfig(DiscordRpcConfig),
    Shutdown,
}

/// Non-blocking handle to the background Discord Rich Presence local IPC worker.
pub struct DiscordRpc {
    tx: Sender<RpcCommand>,
    status: Arc<AtomicU8>,
    worker: Option<JoinHandle<()>>,
}

impl DiscordRpc {
    pub fn new(config: DiscordRpcConfig) -> Self {
        let initial_state = if config.enabled {
            DiscordConnectionState::WaitingForDiscord
        } else {
            DiscordConnectionState::Disabled
        };
        let status = Arc::new(AtomicU8::new(initial_state as u8));
        let worker_status = Arc::clone(&status);
        let (tx, rx) = mpsc::channel();

        let worker = thread::Builder::new()
            .name("riptide-discord-rpc".into())
            .spawn(move || run_worker(rx, config, worker_status))
            .ok();

        Self { tx, status, worker }
    }

    pub fn sync(&self, player: &PlayerState) {
        let _ = self.tx.send(RpcCommand::SyncPlayer(PlaybackSnapshot::from(player)));
    }

    pub fn update_config(&self, config: DiscordRpcConfig) {
        let _ = self.tx.send(RpcCommand::UpdateConfig(config));
    }

    pub fn connection_state(&self) -> DiscordConnectionState {
        DiscordConnectionState::from_u8(self.status.load(Ordering::Relaxed))
    }

    pub fn shutdown(&mut self) {
        let _ = self.tx.send(RpcCommand::Shutdown);
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for DiscordRpc {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Normalized representation of the activity sent to Discord, used for diffing so
/// periodic `current_time` ticks don't trigger redundant IPC traffic.
#[derive(Debug, Clone, PartialEq, Eq)]
struct DesiredActivity {
    details: String,
    state: Option<String>,
    large_image: Option<String>,
    large_text: Option<String>,
    button_url: Option<String>,
    status_display_type: u8,
    /// `(start_unix_secs, end_unix_secs)` when playing a track with known duration.
    timestamps: Option<(i64, i64)>,
}

impl DesiredActivity {
    fn from_snapshot(
        snap: &PlaybackSnapshot,
        config: DiscordRpcConfig,
        now_unix_secs: f64,
    ) -> Option<Self> {
        if !config.enabled || !snap.has_media {
            return None;
        }
        if !snap.is_playing && !config.show_when_paused {
            return None;
        }

        let details = sanitize_discord_text(&snap.title)?;

        let state_raw = if snap.is_playing {
            snap.artist.trim().to_string()
        } else if snap.artist.trim().is_empty() {
            "Paused".to_string()
        } else {
            format!("{} (Paused)", snap.artist.trim())
        };
        let state = sanitize_discord_text(&state_raw);

        let large_image = snap
            .artwork_url
            .as_deref()
            .and_then(normalize_discord_artwork_url);

        let large_text = if large_image.is_some() {
            let album_or_app = if snap.album.trim().is_empty() {
                "Riptide"
            } else {
                snap.album.trim()
            };
            sanitize_discord_text(album_or_app)
        } else {
            None
        };

        let button_url = if config.show_button {
            snap.video_id.as_deref().and_then(build_ytm_watch_url)
        } else {
            None
        };

        let status_display_type = match config.status_display {
            DiscordStatusDisplay::Artist if state.is_none() => {
                DiscordStatusDisplay::AppName.as_discord_value()
            }
            other => other.as_discord_value(),
        };

        let timestamps = if snap.is_playing
            && snap.duration.is_finite()
            && snap.duration > 0.0
            && snap.current_time.is_finite()
        {
            let pos = snap.current_time.clamp(0.0, snap.duration);
            let start = (now_unix_secs - pos).round() as i64;
            let end = (now_unix_secs + (snap.duration - pos)).round() as i64;
            if end > start {
                Some((start, end))
            } else {
                None
            }
        } else {
            None
        };

        Some(Self {
            details,
            state,
            large_image,
            large_text,
            button_url,
            status_display_type,
            timestamps,
        })
    }

    fn differs_meaningfully(&self, previous: &Self) -> bool {
        if self.details != previous.details
            || self.state != previous.state
            || self.large_image != previous.large_image
            || self.large_text != previous.large_text
            || self.button_url != previous.button_url
            || self.status_display_type != previous.status_display_type
        {
            return true;
        }
        match (self.timestamps, previous.timestamps) {
            (None, None) => false,
            (Some(_), None) | (None, Some(_)) => true,
            (Some((s1, e1)), Some((s2, e2))) => {
                (s1 - s2).abs() >= SEEK_DRIFT_SECS || (e1 - e2).abs() >= SEEK_DRIFT_SECS
            }
        }
    }

    fn to_activity_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        // ActivityType::Listening = 2
        obj.insert("type".into(), json!(2));
        obj.insert("status_display_type".into(), json!(self.status_display_type));
        obj.insert("details".into(), json!(self.details));

        if let Some(ref state) = self.state {
            obj.insert("state".into(), json!(state));
        }

        if let Some((start, end)) = self.timestamps {
            // Discord local IPC SET_ACTIVITY expects Unix timestamps in seconds.
            obj.insert("timestamps".into(), json!({ "start": start, "end": end }));
        }

        if let Some(ref large_image) = self.large_image {
            let mut assets = serde_json::Map::new();
            assets.insert("large_image".into(), json!(large_image));
            if let Some(ref large_text) = self.large_text {
                assets.insert("large_text".into(), json!(large_text));
            }
            obj.insert("assets".into(), Value::Object(assets));
        }

        if let Some(ref url) = self.button_url {
            obj.insert(
                "buttons".into(),
                json!([
                    {
                        "label": "Listen on YouTube Music",
                        "url": url,
                    }
                ]),
            );
        }

        Value::Object(obj)
    }
}

fn activities_differ(desired: &Option<DesiredActivity>, last_sent: &Option<DesiredActivity>) -> bool {
    match (desired, last_sent) {
        (None, None) => false,
        (Some(_), None) | (None, Some(_)) => true,
        (Some(a), Some(b)) => a.differs_meaningfully(b),
    }
}

/// Ensures text satisfies Discord Rich Presence constraints:
/// non-empty, at least 2 characters, and at most 128 UTF-8 bytes.
fn sanitize_discord_text(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }

    let mut out = if trimmed.chars().count() < 2 {
        // Discord rejects 1-character details/state; append an invisible zero-width space.
        format!("{trimmed}\u{200B}")
    } else {
        trimmed.to_string()
    };

    if out.len() > 128 {
        // Leave 3 bytes for "…"
        let mut cutoff = 125;
        while cutoff > 0 && !out.is_char_boundary(cutoff) {
            cutoff -= 1;
        }
        out.truncate(cutoff);
        out = out.trim_end().to_string();
        out.push('…');
    }

    Some(out)
}

fn normalize_discord_artwork_url(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") {
        return None;
    }

    let normalized = if trimmed.contains("lh3.googleusercontent.com")
        || trimmed.contains("yt3.ggpht.com")
        || trimmed.contains("yt3.googleusercontent.com")
    {
        if let Some(idx) = trimmed.rfind("=w") {
            format!("{}=w512-h512-l90-rj", &trimmed[..idx])
        } else if let Some(idx) = trimmed.rfind("=s") {
            format!("{}=s512-c-k-c0x00ffffff-no-rj", &trimmed[..idx])
        } else {
            trimmed.to_string()
        }
    } else {
        trimmed.to_string()
    };

    // Discord rejects external asset URLs longer than 256 bytes.
    if normalized.len() <= 256 {
        Some(normalized)
    } else {
        None
    }
}

fn build_ytm_watch_url(video_id: &str) -> Option<String> {
    let id = video_id.trim();
    if id.len() < 8
        || id.len() > 20
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    Some(format!("https://music.youtube.com/watch?v={id}"))
}

fn now_unix_secs_f64() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn run_worker(
    rx: Receiver<RpcCommand>,
    mut config: DiscordRpcConfig,
    status: Arc<AtomicU8>,
) {
    let mut client: Option<DiscordIpcClient> = None;
    let mut latest_player: Option<PlaybackSnapshot> = None;
    let mut last_sent: Option<DesiredActivity> = None;
    let mut has_sent_once = false;
    let mut dirty = false;
    let mut last_send_at: Option<Instant> = None;
    let mut next_reconnect_at = Instant::now();

    let set_status = |s: DiscordConnectionState| {
        status.store(s as u8, Ordering::Relaxed);
    };

    loop {
        // Compute how long we should wait before waking up for a retry or deferred send.
        let now = Instant::now();
        let wait_duration = if !config.enabled {
            Duration::from_secs(60)
        } else if client.is_none() {
            next_reconnect_at.saturating_duration_since(now)
        } else if dirty {
            if let Some(prev) = last_send_at {
                (prev + MIN_SEND_INTERVAL).saturating_duration_since(now)
            } else {
                Duration::ZERO
            }
        } else {
            Duration::from_secs(5)
        };

        let mut shutdown = false;
        let first_cmd = if wait_duration.is_zero() {
            rx.try_recv().ok()
        } else {
            match rx.recv_timeout(wait_duration) {
                Ok(cmd) => Some(cmd),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => {
                    shutdown = true;
                    None
                }
            }
        };

        // Drain any additional queued commands so rapid ticks/seeks coalesce cleanly.
        let handle_cmd = |cmd: RpcCommand,
                              config: &mut DiscordRpcConfig,
                              latest_player: &mut Option<PlaybackSnapshot>,
                              dirty: &mut bool,
                              next_reconnect_at: &mut Instant,
                              shutdown: &mut bool| {
            match cmd {
                RpcCommand::SyncPlayer(snap) => {
                    *latest_player = Some(snap);
                    *dirty = true;
                }
                RpcCommand::UpdateConfig(new_cfg) => {
                    if *config != new_cfg {
                        let was_enabled = config.enabled;
                        *config = new_cfg;
                        *dirty = true;
                        if !was_enabled && new_cfg.enabled {
                            *next_reconnect_at = Instant::now();
                        }
                    }
                }
                RpcCommand::Shutdown => {
                    *shutdown = true;
                }
            }
        };

        if let Some(cmd) = first_cmd {
            handle_cmd(
                cmd,
                &mut config,
                &mut latest_player,
                &mut dirty,
                &mut next_reconnect_at,
                &mut shutdown,
            );
        }
        while let Ok(cmd) = rx.try_recv() {
            handle_cmd(
                cmd,
                &mut config,
                &mut latest_player,
                &mut dirty,
                &mut next_reconnect_at,
                &mut shutdown,
            );
        }

        if shutdown {
            if let Some(mut c) = client.take() {
                let _ = c.clear_activity();
                c.close();
            }
            set_status(DiscordConnectionState::Disabled);
            return;
        }

        // Disabled -> clear any active presence and close the IPC pipe cleanly.
        if !config.enabled {
            if let Some(mut c) = client.take() {
                let _ = c.clear_activity();
                c.close();
            }
            last_sent = None;
            has_sent_once = false;
            dirty = false;
            set_status(DiscordConnectionState::Disabled);
            continue;
        }

        // Enabled -> ensure connected to local Discord client.
        if client.is_none() {
            let now = Instant::now();
            if now >= next_reconnect_at {
                match DiscordIpcClient::connect(DISCORD_CLIENT_ID) {
                    Ok(c) => {
                        client = Some(c);
                        last_sent = None;
                        has_sent_once = false;
                        dirty = true;
                        set_status(DiscordConnectionState::Connected);
                    }
                    Err(_) => {
                        next_reconnect_at = now + RECONNECT_INTERVAL;
                        set_status(DiscordConnectionState::WaitingForDiscord);
                        continue;
                    }
                }
            } else {
                set_status(DiscordConnectionState::WaitingForDiscord);
                continue;
            }
        }

        if !dirty {
            continue;
        }

        let desired = latest_player
            .as_ref()
            .and_then(|snap| DesiredActivity::from_snapshot(snap, config, now_unix_secs_f64()));

        // Skip IPC write if nothing meaningful changed since our last sent payload.
        if has_sent_once && !activities_differ(&desired, &last_sent) {
            dirty = false;
            continue;
        }

        // Respect a short rate-limit window; clearing activity bypasses the delay so
        // pausing/stopping feels immediate.
        let now = Instant::now();
        if desired.is_some()
            && let Some(prev) = last_send_at
            && now.duration_since(prev) < MIN_SEND_INTERVAL
        {
            continue;
        }

        if let Some(ref mut c) = client {
            let send_result = match desired {
                Some(ref activity) => c.set_activity(activity),
                None => c.clear_activity(),
            };
            match send_result {
                Ok(()) => {
                    last_sent = desired;
                    has_sent_once = true;
                    dirty = false;
                    last_send_at = Some(Instant::now());
                    set_status(DiscordConnectionState::Connected);
                }
                Err(_) => {
                    // Discord was closed or restarted; drop pipe and retry later.
                    if let Some(mut dead) = client.take() {
                        dead.close();
                    }
                    last_sent = None;
                    has_sent_once = false;
                    next_reconnect_at = Instant::now() + RECONNECT_INTERVAL;
                    set_status(DiscordConnectionState::WaitingForDiscord);
                }
            }
        }
    }
}

/// Minimal local Discord IPC client speaking the framed JSON protocol over
/// `\\.\pipe\discord-ipc-{0..9}` (Windows) or `$XDG_RUNTIME_DIR/discord-ipc-{0..9}` (Unix).
struct DiscordIpcClient {
    stream: IpcStream,
    nonce: u64,
}

impl DiscordIpcClient {
    fn connect(client_id: &str) -> io::Result<Self> {
        let mut last_err = io::Error::new(io::ErrorKind::NotFound, "Discord IPC pipe not found");
        for slot in 0..10 {
            match IpcStream::connect(slot) {
                Ok(stream) => {
                    let mut client = Self { stream, nonce: 0 };
                    match client.handshake(client_id) {
                        Ok(()) => return Ok(client),
                        Err(e) => {
                            last_err = e;
                        }
                    }
                }
                Err(e) => {
                    last_err = e;
                }
            }
        }
        Err(last_err)
    }

    fn handshake(&mut self, client_id: &str) -> io::Result<()> {
        let payload = json!({
            "v": 1,
            "client_id": client_id,
        });
        self.write_frame(OP_HANDSHAKE, &payload)?;
        let (op, body) = self.read_frame()?;
        if op == OP_CLOSE {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                "Discord closed IPC during handshake",
            ));
        }
        let evt = body.get("evt").and_then(|v| v.as_str());
        if evt == Some("ERROR") {
            return Err(io::Error::new(
                io::ErrorKind::Other,
                "Discord IPC handshake returned ERROR",
            ));
        }
        Ok(())
    }

    fn next_nonce(&mut self) -> String {
        self.nonce = self.nonce.wrapping_add(1);
        format!("riptide-{}-{}", std::process::id(), self.nonce)
    }

    fn set_activity(&mut self, activity: &DesiredActivity) -> io::Result<()> {
        let nonce = self.next_nonce();
        let payload = json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": std::process::id(),
                "activity": activity.to_activity_json(),
            },
            "nonce": nonce,
        });
        self.send_and_drain(&payload)
    }

    fn clear_activity(&mut self) -> io::Result<()> {
        let nonce = self.next_nonce();
        let payload = json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": std::process::id(),
                "activity": Value::Null,
            },
            "nonce": nonce,
        });
        self.send_and_drain(&payload)
    }

    fn send_and_drain(&mut self, payload: &Value) -> io::Result<()> {
        self.write_frame(OP_FRAME, payload)?;
        // Drain response frames (handling any interleaved PING) so the pipe buffer never stalls.
        for _ in 0..4 {
            let (op, body) = self.read_frame()?;
            match op {
                OP_PING => {
                    let _ = self.write_frame(OP_PONG, &body);
                }
                OP_CLOSE => {
                    return Err(io::Error::new(
                        io::ErrorKind::ConnectionReset,
                        "Discord closed IPC connection",
                    ));
                }
                _ => return Ok(()),
            }
        }
        Ok(())
    }

    fn close(&mut self) {
        let _ = self.write_frame(OP_CLOSE, &json!({}));
    }

    fn write_frame(&mut self, opcode: u32, payload: &Value) -> io::Result<()> {
        let bytes = serde_json::to_vec(payload)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let len = u32::try_from(bytes.len())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "IPC payload too large"))?;
        let mut header = [0u8; 8];
        header[0..4].copy_from_slice(&opcode.to_le_bytes());
        header[4..8].copy_from_slice(&len.to_le_bytes());
        self.stream.write_all(&header)?;
        self.stream.write_all(&bytes)?;
        self.stream.flush()
    }

    fn read_frame(&mut self) -> io::Result<(u32, Value)> {
        let mut header = [0u8; 8];
        self.stream.read_exact(&mut header)?;
        let opcode = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
        let len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
        if len > MAX_IPC_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Discord IPC frame exceeded size limit",
            ));
        }
        let mut buf = vec![0u8; len];
        self.stream.read_exact(&mut buf)?;
        let value = serde_json::from_slice(&buf).unwrap_or(Value::Null);
        Ok((opcode, value))
    }
}

#[cfg(target_os = "windows")]
struct IpcStream(std::fs::File);

#[cfg(target_os = "windows")]
impl IpcStream {
    fn connect(slot: u8) -> io::Result<Self> {
        let path = format!(r"\\.\pipe\discord-ipc-{slot}");
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)?;
        Ok(Self(file))
    }
}

#[cfg(target_os = "windows")]
impl Read for IpcStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.read(buf)
    }
}

#[cfg(target_os = "windows")]
impl Write for IpcStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

#[cfg(not(target_os = "windows"))]
struct IpcStream(std::os::unix::net::UnixStream);

#[cfg(not(target_os = "windows"))]
impl IpcStream {
    fn connect(slot: u8) -> io::Result<Self> {
        let dirs = [
            std::env::var("XDG_RUNTIME_DIR").ok(),
            std::env::var("TMPDIR").ok(),
            std::env::var("TMP").ok(),
            std::env::var("TEMP").ok(),
            Some("/tmp".to_string()),
        ];
        let mut last_err = io::Error::new(io::ErrorKind::NotFound, "Discord IPC socket not found");
        for dir in dirs.into_iter().flatten() {
            let path = std::path::Path::new(&dir).join(format!("discord-ipc-{slot}"));
            match std::os::unix::net::UnixStream::connect(&path) {
                Ok(stream) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
                    return Ok(Self(stream));
                }
                Err(e) => last_err = e,
            }
        }
        Err(last_err)
    }
}

#[cfg(not(target_os = "windows"))]
impl Read for IpcStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.read(buf)
    }
}

#[cfg(not(target_os = "windows"))]
impl Write for IpcStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_snapshot() -> PlaybackSnapshot {
        PlaybackSnapshot {
            has_media: true,
            title: "Midnight City".into(),
            artist: "M83".into(),
            album: "Hurry Up, We're Dreaming".into(),
            video_id: Some("dX3k_QDnzHE".into()),
            artwork_url: Some("https://lh3.googleusercontent.com/abc123=w60-h60-l90-rj".into()),
            is_playing: true,
            current_time: 30.0,
            duration: 243.0,
        }
    }

    #[test]
    fn sanitize_pads_single_char_and_truncates_utf8() {
        assert_eq!(sanitize_discord_text(""), None);
        assert_eq!(sanitize_discord_text("   "), None);
        assert_eq!(sanitize_discord_text("V"), Some("V\u{200B}".into()));
        let long = "🎵".repeat(40); // 160 bytes
        let truncated = sanitize_discord_text(&long).unwrap();
        assert!(truncated.len() <= 128);
        assert!(truncated.ends_with('…'));
    }

    #[test]
    fn normalizes_google_artwork_and_rejects_oversized_or_http() {
        assert_eq!(
            normalize_discord_artwork_url(
                "https://lh3.googleusercontent.com/xyz=w60-h60-l90-rj"
            ),
            Some("https://lh3.googleusercontent.com/xyz=w512-h512-l90-rj".into())
        );
        assert_eq!(
            normalize_discord_artwork_url("http://example.com/cover.jpg"),
            None
        );
        let huge = format!("https://example.com/{}", "a".repeat(300));
        assert_eq!(normalize_discord_artwork_url(&huge), None);
    }

    #[test]
    fn playing_payload_has_listening_type_timestamps_and_button() {
        let snap = sample_snapshot();
        let cfg = DiscordRpcConfig::default();
        let activity = DesiredActivity::from_snapshot(&snap, cfg, 1_700_000_000.0).unwrap();
        let json = activity.to_activity_json();

        assert_eq!(json["type"], 2);
        assert_eq!(json["status_display_type"], 0);
        assert_eq!(json["details"], "Midnight City");
        assert_eq!(json["state"], "M83");
        assert_eq!(json["timestamps"]["start"], 1_699_999_970);
        assert_eq!(json["timestamps"]["end"], 1_700_000_213);
        assert_eq!(
            json["assets"]["large_image"],
            "https://lh3.googleusercontent.com/abc123=w512-h512-l90-rj"
        );
        assert_eq!(json["assets"]["large_text"], "Hurry Up, We're Dreaming");
        assert_eq!(json["buttons"][0]["label"], "Listen on YouTube Music");
        assert_eq!(
            json["buttons"][0]["url"],
            "https://music.youtube.com/watch?v=dX3k_QDnzHE"
        );
    }

    #[test]
    fn paused_clears_by_default_and_shows_paused_when_configured() {
        let mut snap = sample_snapshot();
        snap.is_playing = false;

        let default_cfg = DiscordRpcConfig::default();
        assert!(DesiredActivity::from_snapshot(&snap, default_cfg, 1_700_000_000.0).is_none());

        let paused_cfg = DiscordRpcConfig {
            show_when_paused: true,
            ..default_cfg
        };
        let activity = DesiredActivity::from_snapshot(&snap, paused_cfg, 1_700_000_000.0).unwrap();
        let json = activity.to_activity_json();
        assert_eq!(json["state"], "M83 (Paused)");
        assert!(json.get("timestamps").is_none());
    }

    #[test]
    fn diffing_ignores_normal_playback_ticks_and_detects_seeks() {
        let mut snap = sample_snapshot();
        let cfg = DiscordRpcConfig::default();
        let first = DesiredActivity::from_snapshot(&snap, cfg, 1_700_000_000.0).unwrap();

        // Advance playback normally by 1 second (wall clock +1s, current_time +1s)
        snap.current_time = 31.0;
        let tick = DesiredActivity::from_snapshot(&snap, cfg, 1_700_000_001.0).unwrap();
        assert!(!tick.differs_meaningfully(&first));

        // User seeks forward 15 seconds at same wall clock time
        snap.current_time = 46.0;
        let seeked = DesiredActivity::from_snapshot(&snap, cfg, 1_700_000_001.0).unwrap();
        assert!(seeked.differs_meaningfully(&first));
    }
}
