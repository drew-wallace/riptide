use crate::protocol::PlayerState;
use crate::webview::WebController;
#[cfg(target_os = "windows")]
use crate::win_taskbar::TaskbarThumbControls;

#[cfg(target_os = "windows")]
pub(crate) use imp::MediaDispatcher;

/// Sets an explicit Windows AppUserModelID for Riptide before any windows are created so
/// Windows Shell / SMTC can properly identify the unpackaged Win32 process.
#[cfg(target_os = "windows")]
pub fn init_process_app_id(app_id: &str) {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SetCurrentProcessExplicitAppUserModelID(app_id: *const u16) -> i32;
    }

    let wide: Vec<u16> = OsStr::new(app_id).encode_wide().chain(Some(0)).collect();
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
    }
}

#[cfg(not(target_os = "windows"))]
pub fn init_process_app_id(_app_id: &str) {}

/// Native Windows media control integration for Riptide.
///
/// Combines four coordinated layers so hardware media keys, headset buttons, the Windows
/// media overlay, and the taskbar hover preview work reliably whether Riptide is focused,
/// unfocused, or minimized:
/// 1. Windows System Media Transport Controls (SMTC) for Quick Settings / Lock Screen metadata,
///    album art, timeline scrubbing, and Bluetooth/AVRCP controls.
/// 2. Global Win32 `RegisterHotKey` listener (active while Riptide has media loaded) for physical
///    `Play/Pause`, `Next`, `Previous`, and `Stop` keyboard keys—ensuring keys still reach Riptide
///    even though audio streams from the child `msedgewebview2.exe` process.
/// 3. Focused-window `WM_APPCOMMAND` / `WM_KEYDOWN` subclassing as an additional fallback while
///    leaving hardware Volume keys untouched so they keep controlling Windows system volume.
/// 4. Windows Taskbar thumbnail toolbar (`ITaskbarList3`) Previous / Play-Pause / Next buttons
///    underneath Riptide's taskbar hover preview.
///
/// Media key layers share a short deduplication gate so a single keypress can never double-trigger.
pub struct WinMediaControls {
    #[cfg(target_os = "windows")]
    window_title: String,
    #[cfg(target_os = "windows")]
    dispatcher: imp::MediaDispatcher,
    #[cfg(target_os = "windows")]
    smtc: Option<imp::SmtcController>,
    #[cfg(target_os = "windows")]
    hotkeys: Option<imp::GlobalMediaHotkeys>,
    #[cfg(target_os = "windows")]
    subclass: Option<imp::AppCommandSubclass>,
    #[cfg(target_os = "windows")]
    taskbar: Option<TaskbarThumbControls>,
}

impl WinMediaControls {
    pub fn new(window_title: &str, controller: WebController) -> Self {
        #[cfg(target_os = "windows")]
        {
            let dispatcher = imp::MediaDispatcher::new(controller);
            let hotkeys = imp::GlobalMediaHotkeys::spawn(dispatcher.clone());
            let mut this = Self {
                window_title: window_title.to_string(),
                dispatcher,
                smtc: None,
                hotkeys,
                subclass: None,
                taskbar: None,
            };
            this.try_attach_window_hooks();
            this
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (window_title, controller);
            Self {}
        }
    }

    pub fn ensure_attached(&mut self) {
        #[cfg(target_os = "windows")]
        self.try_attach_window_hooks();
    }

    #[cfg(target_os = "windows")]
    fn try_attach_window_hooks(&mut self) {
        if self.smtc.is_some() && self.subclass.is_some() && self.taskbar.is_some() {
            return;
        }
        let hwnd = crate::win_video::find_own_window_by_title(&self.window_title);
        if hwnd == 0 {
            return;
        }
        if self.smtc.is_none() {
            self.smtc = imp::SmtcController::attach(hwnd, self.dispatcher.clone());
        }
        if self.subclass.is_none() {
            self.subclass = imp::AppCommandSubclass::install(hwnd, self.dispatcher.clone());
        }
        if self.taskbar.is_none() {
            self.taskbar = TaskbarThumbControls::attach(hwnd, self.dispatcher.clone());
        }
    }

    pub fn sync(&mut self, player: &PlayerState) {
        #[cfg(target_os = "windows")]
        {
            self.try_attach_window_hooks();
            if let Some(ref mut hotkeys) = self.hotkeys {
                hotkeys.set_active(player.has_media);
            }
            if let Some(ref mut smtc) = self.smtc {
                smtc.sync(player);
            }
            if let Some(ref mut taskbar) = self.taskbar {
                taskbar.sync(player.has_media, player.is_playing);
            }
        }
        #[cfg(not(target_os = "windows"))]
        let _ = player;
    }
}

#[cfg(target_os = "windows")]
fn smtc_artwork_url(url: &str) -> String {
    if url.contains("lh3.googleusercontent.com")
        || url.contains("yt3.ggpht.com")
        || url.contains("yt3.googleusercontent.com")
    {
        if let Some(idx) = url.rfind("=w") {
            return format!("{}=w544-h544-l90-rj", &url[..idx]);
        }
        if let Some(idx) = url.rfind("=s") {
            return format!("{}=s544-c-k-c0x00ffffff-no-rj", &url[..idx]);
        }
    }
    url.to_string()
}

#[cfg(target_os = "windows")]
fn secs_to_ticks(secs: f64) -> i64 {
    if !secs.is_finite() || secs <= 0.0 {
        return 0;
    }
    // WinRT TimeSpan uses 100-nanosecond ticks (10_000_000 ticks/sec)
    (secs * 10_000_000.0).round().clamp(0.0, i64::MAX as f64) as i64
}

#[cfg(target_os = "windows")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MediaActionGroup {
    PlayPause,
    Next,
    Prev,
    Stop,
    SeekFwd,
    SeekBack,
}

#[cfg(target_os = "windows")]
fn should_dispatch_action(
    last: &mut Option<(MediaActionGroup, std::time::Instant)>,
    group: MediaActionGroup,
    now: std::time::Instant,
) -> bool {
    const DEDUP_WINDOW: std::time::Duration = std::time::Duration::from_millis(180);
    if let Some((prev_group, prev_at)) = *last
        && prev_group == group
        && now.duration_since(prev_at) < DEDUP_WINDOW
    {
        return false;
    }
    *last = Some((group, now));
    true
}

#[cfg(target_os = "windows")]
fn decode_appcommand(lparam: isize) -> u16 {
    (((lparam as usize) >> 16) & 0x0FFF) as u16
}

#[cfg(target_os = "windows")]
mod imp {
    use std::sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    };
    use std::time::{Duration, Instant};

    use windows::Foundation::{TimeSpan, TypedEventHandler};
    use windows::Media::{
        AutoRepeatModeChangeRequestedEventArgs, MediaPlaybackAutoRepeatMode, MediaPlaybackStatus,
        MediaPlaybackType, PlaybackPositionChangeRequestedEventArgs,
        ShuffleEnabledChangeRequestedEventArgs, SystemMediaTransportControls,
        SystemMediaTransportControlsButton, SystemMediaTransportControlsButtonPressedEventArgs,
        SystemMediaTransportControlsTimelineProperties,
    };
    use windows::Storage::Streams::{
        DataWriter, InMemoryRandomAccessStream, RandomAccessStreamReference,
    };
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::WinRT::{
        ISystemMediaTransportControlsInterop, RO_INIT_MULTITHREADED, RO_INIT_SINGLETHREADED,
        RoInitialize,
    };
    use windows::core::{HSTRING, factory};

    use super::{
        MediaActionGroup, decode_appcommand, secs_to_ticks, should_dispatch_action,
        smtc_artwork_url,
    };
    use crate::protocol::{PlayerState, RepeatMode, WebCommand};
    use crate::webview::WebController;

    const WM_KEYDOWN: u32 = 0x0100;
    const WM_HOTKEY: u32 = 0x0312;
    const WM_APPCOMMAND: u32 = 0x0319;
    const WM_NCDESTROY: u32 = 0x0082;
    const WM_USER_SET_ACTIVE: u32 = 0x0400 + 1;
    const WM_USER_QUIT: u32 = 0x0400 + 2;

    const HWND_MESSAGE: isize = -3;
    const MOD_NOREPEAT: u32 = 0x4000;

    const VK_MEDIA_NEXT_TRACK: u32 = 0xB0;
    const VK_MEDIA_PREV_TRACK: u32 = 0xB1;
    const VK_MEDIA_STOP: u32 = 0xB2;
    const VK_MEDIA_PLAY_PAUSE: u32 = 0xB3;

    const HOTKEY_PLAY_PAUSE: i32 = 1;
    const HOTKEY_NEXT: i32 = 2;
    const HOTKEY_PREV: i32 = 3;
    const HOTKEY_STOP: i32 = 4;

    const APPCOMMAND_MEDIA_NEXTTRACK: u16 = 11;
    const APPCOMMAND_MEDIA_PREVIOUSTRACK: u16 = 12;
    const APPCOMMAND_MEDIA_STOP: u16 = 13;
    const APPCOMMAND_MEDIA_PLAY_PAUSE: u16 = 14;
    const APPCOMMAND_MEDIA_PLAY: u16 = 46;
    const APPCOMMAND_MEDIA_PAUSE: u16 = 47;
    const APPCOMMAND_MEDIA_FAST_FORWARD: u16 = 49;
    const APPCOMMAND_MEDIA_REWIND: u16 = 50;

    const SUBCLASS_ID: usize = 0x5249_5054; // "RIPT"

    #[repr(C)]
    struct MsgW {
        hwnd: isize,
        message: u32,
        wparam: usize,
        lparam: isize,
        time: u32,
        pt_x: i32,
        pt_y: i32,
    }

    unsafe extern "system" {
        fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            w: i32,
            h: i32,
            parent: isize,
            menu: isize,
            instance: *mut core::ffi::c_void,
            param: *const core::ffi::c_void,
        ) -> isize;
        fn DestroyWindow(hwnd: isize) -> i32;
        fn GetModuleHandleW(lp_module_name: *const u16) -> *mut core::ffi::c_void;
        fn GetMessageW(
            lp_msg: *mut MsgW,
            hwnd: isize,
            msg_filter_min: u32,
            msg_filter_max: u32,
        ) -> i32;
        fn TranslateMessage(lp_msg: *const MsgW) -> i32;
        fn DispatchMessageW(lp_msg: *const MsgW) -> isize;
        fn PostMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> i32;
        fn RegisterHotKey(hwnd: isize, id: i32, fs_modifiers: u32, vk: u32) -> i32;
        fn UnregisterHotKey(hwnd: isize, id: i32) -> i32;
    }

    #[link(name = "comctl32")]
    unsafe extern "system" {
        fn SetWindowSubclass(
            hwnd: isize,
            pfn_subclass: unsafe extern "system" fn(
                isize,
                u32,
                usize,
                isize,
                usize,
                usize,
            ) -> isize,
            u_id_subclass: usize,
            dw_ref_data: usize,
        ) -> i32;
        fn RemoveWindowSubclass(
            hwnd: isize,
            pfn_subclass: unsafe extern "system" fn(
                isize,
                u32,
                usize,
                isize,
                usize,
                usize,
            ) -> isize,
            u_id_subclass: usize,
        ) -> i32;
        fn DefSubclassProc(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
    }

    #[derive(Clone)]
    pub struct MediaDispatcher {
        controller: WebController,
        last_action: Arc<Mutex<Option<(MediaActionGroup, Instant)>>>,
    }

    impl MediaDispatcher {
        pub fn new(controller: WebController) -> Self {
            Self {
                controller,
                last_action: Arc::new(Mutex::new(None)),
            }
        }

        pub(super) fn send_gated(&self, group: MediaActionGroup, cmd: WebCommand) {
            let allow = match self.last_action.lock() {
                Ok(mut guard) => should_dispatch_action(&mut guard, group, Instant::now()),
                Err(_) => true,
            };
            if allow {
                self.controller.send(cmd);
            }
        }

        pub fn send_direct(&self, cmd: WebCommand) {
            self.controller.send(cmd);
        }
    }

    /// Background Win32 message-only window thread that globally intercepts hardware media keys
    /// via `RegisterHotKey` while Riptide has media loaded.
    pub struct GlobalMediaHotkeys {
        hwnd: isize,
        active: bool,
    }

    impl GlobalMediaHotkeys {
        pub fn spawn(dispatcher: MediaDispatcher) -> Option<Self> {
            let (tx, rx) = std::sync::mpsc::channel::<isize>();
            std::thread::Builder::new()
                .name("riptide-media-keys".to_string())
                .spawn(move || {
                    let class_name: Vec<u16> = "STATIC\0".encode_utf16().collect();
                    let title: Vec<u16> = "RiptideMediaHotkeys\0".encode_utf16().collect();
                    let hwnd = unsafe {
                        CreateWindowExW(
                            0,
                            class_name.as_ptr(),
                            title.as_ptr(),
                            0,
                            0,
                            0,
                            0,
                            0,
                            HWND_MESSAGE,
                            0,
                            GetModuleHandleW(core::ptr::null()),
                            core::ptr::null(),
                        )
                    };
                    let _ = tx.send(hwnd);
                    if hwnd == 0 {
                        return;
                    }

                    let mut registered = false;
                    let mut msg = MsgW {
                        hwnd: 0,
                        message: 0,
                        wparam: 0,
                        lparam: 0,
                        time: 0,
                        pt_x: 0,
                        pt_y: 0,
                    };

                    while unsafe { GetMessageW(&mut msg, 0, 0, 0) } > 0 {
                        match msg.message {
                            WM_USER_SET_ACTIVE => {
                                let want = msg.wparam != 0;
                                if want && !registered {
                                    unsafe {
                                        let _ = RegisterHotKey(
                                            hwnd,
                                            HOTKEY_PLAY_PAUSE,
                                            MOD_NOREPEAT,
                                            VK_MEDIA_PLAY_PAUSE,
                                        );
                                        let _ = RegisterHotKey(
                                            hwnd,
                                            HOTKEY_NEXT,
                                            MOD_NOREPEAT,
                                            VK_MEDIA_NEXT_TRACK,
                                        );
                                        let _ = RegisterHotKey(
                                            hwnd,
                                            HOTKEY_PREV,
                                            MOD_NOREPEAT,
                                            VK_MEDIA_PREV_TRACK,
                                        );
                                        let _ = RegisterHotKey(
                                            hwnd,
                                            HOTKEY_STOP,
                                            MOD_NOREPEAT,
                                            VK_MEDIA_STOP,
                                        );
                                    }
                                    registered = true;
                                } else if !want && registered {
                                    unregister_all_hotkeys(hwnd);
                                    registered = false;
                                }
                            }
                            WM_HOTKEY => match msg.wparam as i32 {
                                HOTKEY_PLAY_PAUSE => {
                                    dispatcher.send_gated(
                                        MediaActionGroup::PlayPause,
                                        WebCommand::TogglePlay,
                                    );
                                }
                                HOTKEY_NEXT => {
                                    dispatcher
                                        .send_gated(MediaActionGroup::Next, WebCommand::NextTrack);
                                }
                                HOTKEY_PREV => {
                                    dispatcher
                                        .send_gated(MediaActionGroup::Prev, WebCommand::PrevTrack);
                                }
                                HOTKEY_STOP => {
                                    dispatcher.send_gated(MediaActionGroup::Stop, WebCommand::Stop);
                                }
                                _ => {}
                            },
                            WM_USER_QUIT => {
                                break;
                            }
                            _ => unsafe {
                                TranslateMessage(&msg);
                                DispatchMessageW(&msg);
                            },
                        }
                    }

                    if registered {
                        unregister_all_hotkeys(hwnd);
                    }
                    unsafe {
                        DestroyWindow(hwnd);
                    }
                })
                .ok()?;

            let hwnd = rx.recv().ok()?;
            if hwnd == 0 {
                return None;
            }
            Some(Self {
                hwnd,
                active: false,
            })
        }

        pub fn set_active(&mut self, active: bool) {
            if self.active != active {
                self.active = active;
                unsafe {
                    PostMessageW(
                        self.hwnd,
                        WM_USER_SET_ACTIVE,
                        if active { 1 } else { 0 },
                        0,
                    );
                }
            }
        }
    }

    impl Drop for GlobalMediaHotkeys {
        fn drop(&mut self) {
            if self.hwnd != 0 {
                unsafe {
                    PostMessageW(self.hwnd, WM_USER_QUIT, 0, 0);
                }
            }
        }
    }

    fn unregister_all_hotkeys(hwnd: isize) {
        unsafe {
            let _ = UnregisterHotKey(hwnd, HOTKEY_PLAY_PAUSE);
            let _ = UnregisterHotKey(hwnd, HOTKEY_NEXT);
            let _ = UnregisterHotKey(hwnd, HOTKEY_PREV);
            let _ = UnregisterHotKey(hwnd, HOTKEY_STOP);
        }
    }

    static SUBCLASS_DISPATCHER: OnceLock<Mutex<Option<MediaDispatcher>>> = OnceLock::new();

    /// Subclasses Riptide's main HWND to catch focused `WM_APPCOMMAND` and `VK_MEDIA_*`
    /// messages while leaving Volume commands untouched for Windows system volume.
    pub struct AppCommandSubclass {
        hwnd: isize,
    }

    impl AppCommandSubclass {
        pub fn install(hwnd: isize, dispatcher: MediaDispatcher) -> Option<Self> {
            let slot = SUBCLASS_DISPATCHER.get_or_init(|| Mutex::new(None));
            if let Ok(mut guard) = slot.lock() {
                *guard = Some(dispatcher);
            }
            let ok = unsafe { SetWindowSubclass(hwnd, media_subclass_proc, SUBCLASS_ID, 0) };
            if ok != 0 {
                Some(Self { hwnd })
            } else {
                None
            }
        }
    }

    impl Drop for AppCommandSubclass {
        fn drop(&mut self) {
            if self.hwnd != 0 {
                unsafe {
                    let _ = RemoveWindowSubclass(self.hwnd, media_subclass_proc, SUBCLASS_ID);
                }
            }
            if let Some(slot) = SUBCLASS_DISPATCHER.get()
                && let Ok(mut guard) = slot.lock()
            {
                *guard = None;
            }
        }
    }

    unsafe extern "system" fn media_subclass_proc(
        hwnd: isize,
        msg: u32,
        wparam: usize,
        lparam: isize,
        _id: usize,
        _ref_data: usize,
    ) -> isize {
        match msg {
            WM_APPCOMMAND => {
                let cmd = decode_appcommand(lparam);
                let action = match cmd {
                    APPCOMMAND_MEDIA_PLAY_PAUSE => {
                        Some((MediaActionGroup::PlayPause, WebCommand::TogglePlay))
                    }
                    APPCOMMAND_MEDIA_PLAY => Some((MediaActionGroup::PlayPause, WebCommand::Play)),
                    APPCOMMAND_MEDIA_PAUSE => {
                        Some((MediaActionGroup::PlayPause, WebCommand::Pause))
                    }
                    APPCOMMAND_MEDIA_NEXTTRACK => {
                        Some((MediaActionGroup::Next, WebCommand::NextTrack))
                    }
                    APPCOMMAND_MEDIA_PREVIOUSTRACK => {
                        Some((MediaActionGroup::Prev, WebCommand::PrevTrack))
                    }
                    APPCOMMAND_MEDIA_STOP => Some((MediaActionGroup::Stop, WebCommand::Stop)),
                    APPCOMMAND_MEDIA_FAST_FORWARD => {
                        Some((MediaActionGroup::SeekFwd, WebCommand::SeekBy(10.0)))
                    }
                    APPCOMMAND_MEDIA_REWIND => {
                        Some((MediaActionGroup::SeekBack, WebCommand::SeekBy(-10.0)))
                    }
                    // Intentionally pass APPCOMMAND_VOLUME_* through to Windows system volume
                    _ => None,
                };
                if let Some((group, web_cmd)) = action {
                    if let Some(slot) = SUBCLASS_DISPATCHER.get()
                        && let Ok(guard) = slot.lock()
                        && let Some(ref d) = *guard
                    {
                        d.send_gated(group, web_cmd);
                    }
                    return 1;
                }
            }
            WM_KEYDOWN => {
                let action = match wparam as u32 {
                    VK_MEDIA_PLAY_PAUSE => {
                        Some((MediaActionGroup::PlayPause, WebCommand::TogglePlay))
                    }
                    VK_MEDIA_NEXT_TRACK => Some((MediaActionGroup::Next, WebCommand::NextTrack)),
                    VK_MEDIA_PREV_TRACK => Some((MediaActionGroup::Prev, WebCommand::PrevTrack)),
                    VK_MEDIA_STOP => Some((MediaActionGroup::Stop, WebCommand::Stop)),
                    _ => None,
                };
                if let Some((group, web_cmd)) = action {
                    if let Some(slot) = SUBCLASS_DISPATCHER.get()
                        && let Ok(guard) = slot.lock()
                        && let Some(ref d) = *guard
                    {
                        d.send_gated(group, web_cmd);
                    }
                    return 0;
                }
            }
            WM_NCDESTROY => unsafe {
                let _ = RemoveWindowSubclass(hwnd, media_subclass_proc, SUBCLASS_ID);
            },
            _ => {}
        }
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    fn thumb_http_runtime() -> Option<&'static (tokio::runtime::Runtime, reqwest::Client)> {
        static RT: OnceLock<Option<(tokio::runtime::Runtime, reqwest::Client)>> = OnceLock::new();
        RT.get_or_init(|| {
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(1)
                .thread_name("riptide-smtc-art")
                .enable_all()
                .build()
                .ok()?;
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(8))
                .build()
                .ok()?;
            Some((rt, client))
        })
        .as_ref()
    }

    pub struct SmtcController {
        smtc: SystemMediaTransportControls,
        btn_token: i64,
        pos_token: i64,
        shuffle_token: i64,
        repeat_token: i64,
        art_gen: Arc<AtomicU64>,
        enabled: bool,
        last_title: String,
        last_artist: String,
        last_album: String,
        last_artwork: Option<String>,
        last_status: Option<MediaPlaybackStatus>,
        last_shuffle: Option<bool>,
        last_repeat: Option<RepeatMode>,
        last_duration: f64,
        last_position: f64,
        last_timeline_at: Option<Instant>,
        last_timeline_playing: bool,
    }

    impl SmtcController {
        pub fn attach(hwnd_raw: isize, dispatcher: MediaDispatcher) -> Option<Self> {
            let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);

            let interop = match factory::<
                SystemMediaTransportControls,
                ISystemMediaTransportControlsInterop,
            >() {
                Ok(f) => f,
                Err(_) => {
                    let _ = unsafe { RoInitialize(RO_INIT_SINGLETHREADED) };
                    factory::<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>()
                        .ok()?
                }
            };

            let smtc: SystemMediaTransportControls = unsafe { interop.GetForWindow(hwnd).ok()? };

            let _ = smtc.SetIsEnabled(false);
            let _ = smtc.SetPlaybackStatus(MediaPlaybackStatus::Closed);

            let btn_disp = dispatcher.clone();
            let btn_token = smtc
                .ButtonPressed(&TypedEventHandler::<
                    SystemMediaTransportControls,
                    SystemMediaTransportControlsButtonPressedEventArgs,
                >::new(move |_, args| {
                    if let Some(args) = args.as_ref()
                        && let Ok(button) = args.Button()
                    {
                        match button {
                            SystemMediaTransportControlsButton::Play => {
                                btn_disp.send_gated(MediaActionGroup::PlayPause, WebCommand::Play);
                            }
                            SystemMediaTransportControlsButton::Pause => {
                                btn_disp.send_gated(MediaActionGroup::PlayPause, WebCommand::Pause);
                            }
                            SystemMediaTransportControlsButton::Stop => {
                                btn_disp.send_gated(MediaActionGroup::Stop, WebCommand::Stop);
                            }
                            SystemMediaTransportControlsButton::Next => {
                                btn_disp.send_gated(MediaActionGroup::Next, WebCommand::NextTrack);
                            }
                            SystemMediaTransportControlsButton::Previous => {
                                btn_disp.send_gated(MediaActionGroup::Prev, WebCommand::PrevTrack);
                            }
                            SystemMediaTransportControlsButton::FastForward => {
                                btn_disp
                                    .send_gated(MediaActionGroup::SeekFwd, WebCommand::SeekBy(10.0));
                            }
                            SystemMediaTransportControlsButton::Rewind => {
                                btn_disp.send_gated(
                                    MediaActionGroup::SeekBack,
                                    WebCommand::SeekBy(-10.0),
                                );
                            }
                            _ => {}
                        }
                    }
                    Ok(())
                }))
                .unwrap_or(0);

            let pos_disp = dispatcher.clone();
            let pos_token = smtc
                .PlaybackPositionChangeRequested(&TypedEventHandler::<
                    SystemMediaTransportControls,
                    PlaybackPositionChangeRequestedEventArgs,
                >::new(move |_, args| {
                    if let Some(args) = args.as_ref()
                        && let Ok(ts) = args.RequestedPlaybackPosition()
                    {
                        let secs = (ts.Duration as f64 / 10_000_000.0).max(0.0);
                        pos_disp.send_direct(WebCommand::SeekSeconds(secs));
                    }
                    Ok(())
                }))
                .unwrap_or(0);

            let shuf_disp = dispatcher.clone();
            let shuffle_token = smtc
                .ShuffleEnabledChangeRequested(&TypedEventHandler::<
                    SystemMediaTransportControls,
                    ShuffleEnabledChangeRequestedEventArgs,
                >::new(move |_, args| {
                    if let Some(args) = args.as_ref()
                        && let Ok(enabled) = args.RequestedShuffleEnabled()
                    {
                        shuf_disp.send_direct(WebCommand::SetShuffle(enabled));
                    }
                    Ok(())
                }))
                .unwrap_or(0);

            let rep_disp = dispatcher;
            let repeat_token = smtc
                .AutoRepeatModeChangeRequested(&TypedEventHandler::<
                    SystemMediaTransportControls,
                    AutoRepeatModeChangeRequestedEventArgs,
                >::new(move |_, args| {
                    if let Some(args) = args.as_ref()
                        && let Ok(mode) = args.RequestedAutoRepeatMode()
                    {
                        let target = match mode {
                            MediaPlaybackAutoRepeatMode::List => RepeatMode::All,
                            MediaPlaybackAutoRepeatMode::Track => RepeatMode::One,
                            _ => RepeatMode::Off,
                        };
                        rep_disp.send_direct(WebCommand::SetRepeatMode(target));
                    }
                    Ok(())
                }))
                .unwrap_or(0);

            Some(Self {
                smtc,
                btn_token,
                pos_token,
                shuffle_token,
                repeat_token,
                art_gen: Arc::new(AtomicU64::new(0)),
                enabled: false,
                last_title: String::new(),
                last_artist: String::new(),
                last_album: String::new(),
                last_artwork: None,
                last_status: Some(MediaPlaybackStatus::Closed),
                last_shuffle: None,
                last_repeat: None,
                last_duration: 0.0,
                last_position: 0.0,
                last_timeline_at: None,
                last_timeline_playing: false,
            })
        }

        fn enable_controls(&self) {
            let _ = self.smtc.SetIsEnabled(true);
            let _ = self.smtc.SetIsPlayEnabled(true);
            let _ = self.smtc.SetIsPauseEnabled(true);
            let _ = self.smtc.SetIsStopEnabled(true);
            let _ = self.smtc.SetIsNextEnabled(true);
            let _ = self.smtc.SetIsPreviousEnabled(true);
            let _ = self.smtc.SetIsFastForwardEnabled(true);
            let _ = self.smtc.SetIsRewindEnabled(true);
        }

        pub fn sync(&mut self, player: &PlayerState) {
            if !player.has_media {
                if self.enabled {
                    self.art_gen.fetch_add(1, Ordering::Relaxed);
                    let _ = self.smtc.SetPlaybackStatus(MediaPlaybackStatus::Closed);
                    let _ = self.smtc.SetIsEnabled(false);
                    if let Ok(updater) = self.smtc.DisplayUpdater() {
                        let _ = updater.ClearAll();
                        let _ = updater.Update();
                    }
                    self.enabled = false;
                    self.last_status = Some(MediaPlaybackStatus::Closed);
                    self.last_title.clear();
                    self.last_artist.clear();
                    self.last_album.clear();
                    self.last_artwork = None;
                    self.last_timeline_at = None;
                }
                return;
            }

            if !self.enabled {
                self.enable_controls();
                self.enabled = true;
            }

            let next_status = if player.is_playing {
                MediaPlaybackStatus::Playing
            } else {
                MediaPlaybackStatus::Paused
            };
            if self.last_status != Some(next_status) {
                let _ = self.smtc.SetPlaybackStatus(next_status);
                self.last_status = Some(next_status);
            }

            if self.last_shuffle != Some(player.is_shuffled) {
                let _ = self.smtc.SetShuffleEnabled(player.is_shuffled);
                self.last_shuffle = Some(player.is_shuffled);
            }

            if self.last_repeat != Some(player.repeat_mode) {
                let win_repeat = match player.repeat_mode {
                    RepeatMode::Off => MediaPlaybackAutoRepeatMode::None,
                    RepeatMode::All => MediaPlaybackAutoRepeatMode::List,
                    RepeatMode::One => MediaPlaybackAutoRepeatMode::Track,
                };
                let _ = self.smtc.SetAutoRepeatMode(win_repeat);
                self.last_repeat = Some(player.repeat_mode);
            }

            let text_changed = self.last_title != player.title
                || self.last_artist != player.artist
                || self.last_album != player.album;
            let artwork_changed = self.last_artwork != player.artwork_url;
            let metadata_changed = text_changed || artwork_changed;

            if metadata_changed {
                if let Ok(updater) = self.smtc.DisplayUpdater() {
                    let _ = updater.SetType(MediaPlaybackType::Music);
                    if let Ok(music) = updater.MusicProperties() {
                        let _ = music.SetTitle(&HSTRING::from(&player.title));
                        let _ = music.SetArtist(&HSTRING::from(&player.artist));
                        let _ = music.SetAlbumTitle(&HSTRING::from(&player.album));
                    }
                    if artwork_changed && player.artwork_url.is_none() {
                        let _ = updater.SetThumbnail(None);
                    }
                    // Publish text metadata immediately without blocking on artwork download
                    let _ = updater.Update();
                }

                if artwork_changed {
                    let generation = self.art_gen.fetch_add(1, Ordering::Relaxed) + 1;
                    if let Some(ref url) = player.artwork_url
                        && (url.starts_with("https://") || url.starts_with("http://"))
                    {
                        self.spawn_thumbnail_update(smtc_artwork_url(url), generation);
                    }
                }

                self.last_title = player.title.clone();
                self.last_artist = player.artist.clone();
                self.last_album = player.album.clone();
                self.last_artwork = player.artwork_url.clone();
            }

            // Update Windows 11 Quick Settings timeline scrubber without flooding WinRT
            let dur = if player.duration.is_finite() && player.duration > 0.0 {
                player.duration
            } else {
                0.0
            };
            let pos = if player.current_time.is_finite() && player.current_time > 0.0 {
                player.current_time.min(dur)
            } else {
                0.0
            };

            let now = Instant::now();
            let predicted_pos = match self.last_timeline_at {
                Some(t) if self.last_timeline_playing => {
                    self.last_position + now.duration_since(t).as_secs_f64()
                }
                _ => self.last_position,
            };
            let periodic_refresh = self.last_timeline_at.is_none_or(|t| {
                player.is_playing && now.duration_since(t) >= Duration::from_secs(5)
            });

            let timeline_changed = metadata_changed
                || self.last_timeline_at.is_none()
                || self.last_timeline_playing != player.is_playing
                || (dur - self.last_duration).abs() > 0.5
                || (pos - predicted_pos).abs() > 1.5
                || periodic_refresh;

            if timeline_changed
                && let Ok(props) = SystemMediaTransportControlsTimelineProperties::new()
            {
                let zero = TimeSpan { Duration: 0 };
                let end = TimeSpan {
                    Duration: secs_to_ticks(dur),
                };
                let cur = TimeSpan {
                    Duration: secs_to_ticks(pos),
                };
                let _ = props.SetStartTime(zero);
                let _ = props.SetMinSeekTime(zero);
                let _ = props.SetEndTime(end);
                let _ = props.SetMaxSeekTime(end);
                let _ = props.SetPosition(cur);
                let _ = self.smtc.UpdateTimelineProperties(&props);

                self.last_duration = dur;
                self.last_position = pos;
                self.last_timeline_at = Some(now);
                self.last_timeline_playing = player.is_playing;
            }
        }

        fn spawn_thumbnail_update(&self, url: String, generation: u64) {
            let Some((rt, client)) = thumb_http_runtime() else {
                return;
            };
            let client = client.clone();
            let smtc = self.smtc.clone();
            let art_gen = self.art_gen.clone();

            rt.spawn(async move {
                let Ok(resp) = client.get(&url).send().await else {
                    return;
                };
                if !resp.status().is_success() {
                    return;
                }
                let Ok(bytes) = resp.bytes().await else {
                    return;
                };
                if bytes.is_empty() || bytes.len() > 4 * 1024 * 1024 {
                    return;
                }
                if art_gen.load(Ordering::Relaxed) != generation {
                    return;
                }

                // Build an in-memory WinRT stream on an MTA thread (avoids Windows 11's broken
                // CreateFromUri(https://...) thumbnail loader in SMTC).
                let _ = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
                if let Ok(stream) = InMemoryRandomAccessStream::new()
                    && let Ok(writer) = DataWriter::CreateDataWriter(&stream)
                    && writer.WriteBytes(&bytes).is_ok()
                    && let Ok(store_op) = writer.StoreAsync()
                    && store_op.get().is_ok()
                {
                    if let Ok(flush_op) = writer.FlushAsync() {
                        let _ = flush_op.get();
                    }
                    let _ = writer.DetachStream();
                    let _ = stream.Seek(0);
                    if art_gen.load(Ordering::Relaxed) == generation
                        && let Ok(stream_ref) = RandomAccessStreamReference::CreateFromStream(&stream)
                        && let Ok(updater) = smtc.DisplayUpdater()
                    {
                        let _ = updater.SetThumbnail(&stream_ref);
                        let _ = updater.Update();
                    }
                }
            });
        }
    }

    impl Drop for SmtcController {
        fn drop(&mut self) {
            self.art_gen.fetch_add(1, Ordering::Relaxed);
            if self.btn_token != 0 {
                let _ = self.smtc.RemoveButtonPressed(self.btn_token);
            }
            if self.pos_token != 0 {
                let _ = self.smtc.RemovePlaybackPositionChangeRequested(self.pos_token);
            }
            if self.shuffle_token != 0 {
                let _ = self.smtc.RemoveShuffleEnabledChangeRequested(self.shuffle_token);
            }
            if self.repeat_token != 0 {
                let _ = self.smtc.RemoveAutoRepeatModeChangeRequested(self.repeat_token);
            }
            let _ = self.smtc.SetPlaybackStatus(MediaPlaybackStatus::Closed);
            let _ = self.smtc.SetIsEnabled(false);
        }
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use std::time::{Duration, Instant};

    use super::*;

    #[test]
    fn converts_seconds_to_winrt_ticks() {
        assert_eq!(secs_to_ticks(0.0), 0);
        assert_eq!(secs_to_ticks(-3.0), 0);
        assert_eq!(secs_to_ticks(f64::NAN), 0);
        assert_eq!(secs_to_ticks(1.5), 15_000_000);
        assert_eq!(secs_to_ticks(180.0), 1_800_000_000);
    }

    #[test]
    fn upscales_google_artwork_for_smtc() {
        assert_eq!(
            smtc_artwork_url("https://lh3.googleusercontent.com/abc=w60-h60-l90-rj"),
            "https://lh3.googleusercontent.com/abc=w544-h544-l90-rj"
        );
        assert_eq!(
            smtc_artwork_url("https://cdn.example.com/cover.jpg"),
            "https://cdn.example.com/cover.jpg"
        );
    }

    #[test]
    fn deduplicates_rapid_duplicate_media_events() {
        let mut last = None;
        let t0 = Instant::now();
        assert!(should_dispatch_action(
            &mut last,
            MediaActionGroup::PlayPause,
            t0
        ));
        assert!(!should_dispatch_action(
            &mut last,
            MediaActionGroup::PlayPause,
            t0 + Duration::from_millis(50)
        ));
        assert!(should_dispatch_action(
            &mut last,
            MediaActionGroup::Next,
            t0 + Duration::from_millis(60)
        ));
        assert!(should_dispatch_action(
            &mut last,
            MediaActionGroup::Next,
            t0 + Duration::from_millis(300)
        ));
    }

    #[test]
    fn decodes_wm_appcommand_lparam() {
        // APPCOMMAND_MEDIA_PLAY_PAUSE (14) in high word with FAPPCOMMAND_KEY (0x0000) or OEM (0x1000)
        assert_eq!(decode_appcommand((14isize) << 16), 14);
        assert_eq!(decode_appcommand(((14usize | 0x8000) << 16) as isize), 14);
        assert_eq!(decode_appcommand(((11usize | 0x1000) << 16) as isize), 11);
    }
}
