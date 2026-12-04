//! Native Windows taskbar thumbnail toolbar media controls (`ITaskbarList3`).
//!
//! Adds Previous, Play/Pause, and Next buttons underneath Riptide's Windows taskbar
//! hover preview (just like TIDAL), with procedural DPI-aware anti-aliased icons,
//! light/dark taskbar theme adaptation, live Play/Pause state syncing, and automatic
//! recovery if `explorer.exe` restarts.

#[cfg(target_os = "windows")]
use crate::win_media::MediaDispatcher;

/// Manages the Windows taskbar hover thumbnail toolbar buttons for Riptide's main window.
pub struct TaskbarThumbControls {
    #[cfg(target_os = "windows")]
    hwnd: isize,
}

impl TaskbarThumbControls {
    #[cfg(target_os = "windows")]
    pub fn attach(hwnd: isize, dispatcher: MediaDispatcher) -> Option<Self> {
        imp::attach(hwnd, dispatcher).then_some(Self { hwnd })
    }

    #[cfg(target_os = "windows")]
    pub fn sync(&mut self, has_media: bool, is_playing: bool) {
        imp::sync(self.hwnd, has_media, is_playing);
    }
}

#[cfg(target_os = "windows")]
impl Drop for TaskbarThumbControls {
    fn drop(&mut self) {
        imp::detach(self.hwnd);
    }
}

#[cfg(target_os = "windows")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GlyphKind {
    Previous,
    Play,
    Pause,
    Next,
}

#[cfg(target_os = "windows")]
const BTN_PREV: u32 = 1001;
#[cfg(target_os = "windows")]
const BTN_PLAY_PAUSE: u32 = 1002;
#[cfg(target_os = "windows")]
const BTN_NEXT: u32 = 1003;

#[cfg(target_os = "windows")]
fn decode_thumbar_command(wparam: usize) -> Option<u32> {
    const THBN_CLICKED: u32 = 0x1800;
    let hiword = ((wparam >> 16) & 0xFFFF) as u32;
    let loword = (wparam & 0xFFFF) as u32;
    if hiword == THBN_CLICKED {
        Some(loword)
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn encode_tooltip(tip: &str) -> [u16; 260] {
    let mut buf = [0u16; 260];
    for (slot, unit) in buf.iter_mut().take(259).zip(tip.encode_utf16()) {
        *slot = unit;
    }
    buf
}

#[cfg(target_os = "windows")]
fn point_in_triangle(px: f32, py: f32, a: (f32, f32), b: (f32, f32), c: (f32, f32)) -> bool {
    let d1 = (px - b.0) * (a.1 - b.1) - (a.0 - b.0) * (py - b.1);
    let d2 = (px - c.0) * (b.1 - c.1) - (b.0 - c.0) * (py - c.1);
    let d3 = (px - a.0) * (c.1 - a.1) - (c.0 - a.0) * (py - a.1);
    let has_neg = (d1 < 0.0) || (d2 < 0.0) || (d3 < 0.0);
    let has_pos = (d1 > 0.0) || (d2 > 0.0) || (d3 > 0.0);
    !(has_neg && has_pos)
}

#[cfg(target_os = "windows")]
fn point_in_rect(px: f32, py: f32, x0: f32, y0: f32, x1: f32, y1: f32) -> bool {
    px >= x0 && px <= x1 && py >= y0 && py <= y1
}

#[cfg(target_os = "windows")]
fn hit_test_glyph(kind: GlyphKind, nx: f32, ny: f32) -> bool {
    match kind {
        GlyphKind::Play => point_in_triangle(nx, ny, (0.25, 0.14), (0.84, 0.50), (0.25, 0.86)),
        GlyphKind::Pause => {
            point_in_rect(nx, ny, 0.22, 0.15, 0.41, 0.85)
                || point_in_rect(nx, ny, 0.59, 0.15, 0.78, 0.85)
        }
        GlyphKind::Previous => {
            point_in_rect(nx, ny, 0.16, 0.16, 0.28, 0.84)
                || point_in_triangle(nx, ny, (0.84, 0.16), (0.30, 0.50), (0.84, 0.84))
        }
        GlyphKind::Next => {
            point_in_triangle(nx, ny, (0.16, 0.16), (0.70, 0.50), (0.16, 0.84))
                || point_in_rect(nx, ny, 0.72, 0.16, 0.84, 0.84)
        }
    }
}

/// Renders a crisp, 4x4 supersampled, premultiplied 32-bit BGRA icon buffer (top-down).
#[cfg(target_os = "windows")]
fn render_glyph_bgra(kind: GlyphKind, size: u32, fg_rgb: (u8, u8, u8)) -> Vec<u8> {
    let mut pixels = Vec::with_capacity((size * size * 4) as usize);
    let s = size as f32;
    let (fg_r, fg_g, fg_b) = fg_rgb;

    for py in 0..size {
        for px in 0..size {
            let mut hits = 0u32;
            for sy in 0..4 {
                let ny = (py as f32 + (sy as f32 + 0.5) * 0.25) / s;
                for sx in 0..4 {
                    let nx = (px as f32 + (sx as f32 + 0.5) * 0.25) / s;
                    if hit_test_glyph(kind, nx, ny) {
                        hits += 1;
                    }
                }
            }
            if hits == 0 {
                pixels.extend_from_slice(&[0, 0, 0, 0]);
            } else {
                let a = ((hits * 255 + 8) / 16).min(255) as u8;
                let r = ((fg_r as u32 * a as u32 + 127) / 255) as u8;
                let g = ((fg_g as u32 * a as u32 + 127) / 255) as u8;
                let b = ((fg_b as u32 * a as u32 + 127) / 255) as u8;
                pixels.extend_from_slice(&[b, g, r, a]);
            }
        }
    }
    pixels
}

#[cfg(target_os = "windows")]
mod imp {
    use std::cell::RefCell;
    use std::ffi::c_void;

    use windows::Win32::Foundation::{HWND, TRUE};
    use windows::Win32::Graphics::Gdi::{
        BI_BITFIELDS, BITMAPINFO, BITMAPV5HEADER, CreateBitmap, CreateDIBSection, DIB_RGB_COLORS,
        DeleteObject, GetDC, HBITMAP, ReleaseDC,
    };
    use windows::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
    };
    use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};
    use windows::Win32::UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi};
    use windows::Win32::UI::Shell::{
        ITaskbarList3, THB_FLAGS, THB_ICON, THB_TOOLTIP, THBF_DISABLED, THBF_ENABLED, THUMBBUTTON,
        TaskbarList,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        ChangeWindowMessageFilterEx, CreateIconIndirect, DestroyIcon, GetSystemMetrics, HICON,
        ICONINFO, MSGFLT_ALLOW, RegisterWindowMessageW, SM_CXSMICON, WM_COMMAND, WM_DPICHANGED,
        WM_NCDESTROY, WM_SETTINGCHANGE,
    };
    use windows::core::w;

    use super::{
        BTN_NEXT, BTN_PLAY_PAUSE, BTN_PREV, GlyphKind, decode_thumbar_command, encode_tooltip,
        render_glyph_bgra,
    };
    use crate::protocol::WebCommand;
    use crate::win_media::MediaDispatcher;

    const TASKBAR_SUBCLASS_ID: usize = 0x5249_5055; // "RIPU"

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

    #[derive(Clone, Copy)]
    pub(super) struct ThumbIcons {
        prev: HICON,
        play: HICON,
        pause: HICON,
        next: HICON,
    }

    impl ThumbIcons {
        pub(super) fn build(size: u32, light_theme: bool) -> Option<Self> {
            let fg = if light_theme {
                (24, 24, 24)
            } else {
                (255, 255, 255)
            };
            let prev = create_glyph_hicon(GlyphKind::Previous, size, fg)?;
            let Some(play) = create_glyph_hicon(GlyphKind::Play, size, fg) else {
                unsafe {
                    let _ = DestroyIcon(prev);
                }
                return None;
            };
            let Some(pause) = create_glyph_hicon(GlyphKind::Pause, size, fg) else {
                unsafe {
                    let _ = DestroyIcon(prev);
                    let _ = DestroyIcon(play);
                }
                return None;
            };
            let Some(next) = create_glyph_hicon(GlyphKind::Next, size, fg) else {
                unsafe {
                    let _ = DestroyIcon(prev);
                    let _ = DestroyIcon(play);
                    let _ = DestroyIcon(pause);
                }
                return None;
            };
            Some(Self {
                prev,
                play,
                pause,
                next,
            })
        }

        pub(super) fn destroy(self) {
            unsafe {
                let _ = DestroyIcon(self.prev);
                let _ = DestroyIcon(self.play);
                let _ = DestroyIcon(self.pause);
                let _ = DestroyIcon(self.next);
            }
        }
    }

    struct TaskbarRuntime {
        hwnd: HWND,
        wm_taskbar_created: u32,
        dispatcher: MediaDispatcher,
        taskbar: Option<ITaskbarList3>,
        icons: ThumbIcons,
        icon_size: u32,
        light_theme: bool,
        buttons_added: bool,
        has_media: bool,
        is_playing: bool,
        last_synced: Option<(bool, bool)>,
    }

    impl Drop for TaskbarRuntime {
        fn drop(&mut self) {
            self.icons.destroy();
        }
    }

    thread_local! {
        static TASKBAR_STATE: RefCell<Option<TaskbarRuntime>> = const { RefCell::new(None) };
    }

    fn query_icon_size(hwnd: HWND) -> u32 {
        unsafe {
            let dpi = GetDpiForWindow(hwnd);
            let px = if dpi > 0 {
                GetSystemMetricsForDpi(SM_CXSMICON, dpi)
            } else {
                GetSystemMetrics(SM_CXSMICON)
            };
            if px > 0 {
                (px as u32).clamp(16, 64)
            } else {
                16
            }
        }
    }

    fn query_system_uses_light_theme() -> bool {
        let mut value: u32 = 0;
        let mut size: u32 = core::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                w!(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"),
                w!("SystemUsesLightTheme"),
                RRF_RT_REG_DWORD,
                None,
                Some((&mut value as *mut u32).cast::<c_void>()),
                Some(&mut size),
            )
        };
        status.is_ok() && value != 0
    }

    fn create_taskbar_list() -> Option<ITaskbarList3> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let list: ITaskbarList3 =
                CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER).ok()?;
            list.HrInit().ok()?;
            Some(list)
        }
    }

    fn create_glyph_hicon(kind: GlyphKind, size: u32, fg_rgb: (u8, u8, u8)) -> Option<HICON> {
        let bgra = render_glyph_bgra(kind, size, fg_rgb);

        let header = BITMAPV5HEADER {
            bV5Size: core::mem::size_of::<BITMAPV5HEADER>() as u32,
            bV5Width: size as i32,
            bV5Height: -(size as i32), // top-down DIB
            bV5Planes: 1,
            bV5BitCount: 32,
            bV5Compression: BI_BITFIELDS,
            bV5RedMask: 0x00FF_0000,
            bV5GreenMask: 0x0000_FF00,
            bV5BlueMask: 0x0000_00FF,
            bV5AlphaMask: 0xFF00_0000,
            ..Default::default()
        };

        unsafe {
            let hdc = GetDC(None);
            let mut bits: *mut c_void = core::ptr::null_mut();
            let color_bmp: HBITMAP = match CreateDIBSection(
                Some(hdc),
                (&header as *const BITMAPV5HEADER).cast::<BITMAPINFO>(),
                DIB_RGB_COLORS,
                &mut bits,
                None,
                0,
            ) {
                Ok(bmp) => bmp,
                Err(_) => {
                    let _ = ReleaseDC(None, hdc);
                    return None;
                }
            };
            let _ = ReleaseDC(None, hdc);

            if color_bmp.is_invalid() || bits.is_null() {
                if !color_bmp.is_invalid() {
                    let _ = DeleteObject(color_bmp.into());
                }
                return None;
            }

            core::ptr::copy_nonoverlapping(bgra.as_ptr(), bits.cast::<u8>(), bgra.len());

            // 1-bit AND mask (all zeros since alpha comes from the 32-bit DIB), WORD-aligned rows
            let mask_row_bytes = (size.div_ceil(16) * 2) as usize;
            let mask_bits = vec![0u8; mask_row_bytes * size as usize];
            let mask_bmp = CreateBitmap(
                size as i32,
                size as i32,
                1,
                1,
                Some(mask_bits.as_ptr().cast::<c_void>()),
            );
            if mask_bmp.is_invalid() {
                let _ = DeleteObject(color_bmp.into());
                return None;
            }

            let info = ICONINFO {
                fIcon: TRUE,
                xHotspot: 0,
                yHotspot: 0,
                hbmMask: mask_bmp,
                hbmColor: color_bmp,
            };

            let hicon = CreateIconIndirect(&info).ok();
            let _ = DeleteObject(color_bmp.into());
            let _ = DeleteObject(mask_bmp.into());
            hicon
        }
    }

    fn build_buttons(icons: ThumbIcons, has_media: bool, is_playing: bool) -> [THUMBBUTTON; 3] {
        let mask = THB_ICON | THB_TOOLTIP | THB_FLAGS;
        let flags = if has_media {
            THBF_ENABLED
        } else {
            THBF_DISABLED
        };
        let (play_icon, play_tip) = if is_playing {
            (icons.pause, "Pause")
        } else {
            (icons.play, "Play")
        };

        [
            THUMBBUTTON {
                dwMask: mask,
                iId: BTN_PREV,
                iBitmap: 0,
                hIcon: icons.prev,
                szTip: encode_tooltip("Previous"),
                dwFlags: flags,
            },
            THUMBBUTTON {
                dwMask: mask,
                iId: BTN_PLAY_PAUSE,
                iBitmap: 0,
                hIcon: play_icon,
                szTip: encode_tooltip(play_tip),
                dwFlags: flags,
            },
            THUMBBUTTON {
                dwMask: mask,
                iId: BTN_NEXT,
                iBitmap: 0,
                hIcon: icons.next,
                szTip: encode_tooltip("Next"),
                dwFlags: flags,
            },
        ]
    }

    /// Pushes button additions or updates without holding the thread-local `RefCell` borrow
    /// across COM calls (which may pump STA messages and re-enter `taskbar_subclass_proc`).
    fn flush_buttons(force_readd: bool, force_update: bool) {
        let job = TASKBAR_STATE.with(|cell| {
            let Ok(mut slot) = cell.try_borrow_mut() else {
                return None;
            };
            let rt = slot.as_mut()?;

            if force_readd {
                rt.buttons_added = false;
                rt.last_synced = None;
                rt.taskbar = create_taskbar_list();
            } else if rt.taskbar.is_none() {
                rt.taskbar = create_taskbar_list();
            }

            let taskbar = rt.taskbar.clone()?;
            let need_add = !rt.buttons_added;
            let desired = (rt.has_media, rt.is_playing);
            if !need_add && !force_update && rt.last_synced == Some(desired) {
                return None;
            }
            let buttons = build_buttons(rt.icons, rt.has_media, rt.is_playing);
            Some((taskbar, rt.hwnd, need_add, buttons, desired))
        });

        let Some((taskbar, hwnd, need_add, buttons, desired)) = job else {
            return;
        };

        let result = unsafe {
            if need_add {
                taskbar.ThumbBarAddButtons(hwnd, &buttons)
            } else {
                taskbar.ThumbBarUpdateButtons(hwnd, &buttons)
            }
        };

        if result.is_ok() {
            TASKBAR_STATE.with(|cell| {
                if let Ok(mut slot) = cell.try_borrow_mut()
                    && let Some(rt) = slot.as_mut()
                    && rt.hwnd == hwnd
                {
                    if need_add {
                        rt.buttons_added = true;
                    }
                    rt.last_synced = Some(desired);
                }
            });
        }
    }

    fn refresh_icons_if_needed(hwnd: HWND) {
        let old_icons = TASKBAR_STATE.with(|cell| {
            let Ok(mut slot) = cell.try_borrow_mut() else {
                return None;
            };
            let rt = slot.as_mut()?;
            if rt.hwnd != hwnd {
                return None;
            }
            let next_size = query_icon_size(hwnd);
            let next_light = query_system_uses_light_theme();
            if next_size == rt.icon_size && next_light == rt.light_theme {
                return None;
            }
            let new_icons = ThumbIcons::build(next_size, next_light)?;
            let old = rt.icons;
            rt.icons = new_icons;
            rt.icon_size = next_size;
            rt.light_theme = next_light;
            Some(old)
        });

        if let Some(old) = old_icons {
            flush_buttons(false, true);
            old.destroy();
        }
    }

    pub fn attach(hwnd_raw: isize, dispatcher: MediaDispatcher) -> bool {
        if hwnd_raw == 0 {
            return false;
        }
        let hwnd = HWND(hwnd_raw as *mut c_void);

        let wm_taskbar_created = unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) };
        if wm_taskbar_created != 0 {
            unsafe {
                let _ = ChangeWindowMessageFilterEx(hwnd, wm_taskbar_created, MSGFLT_ALLOW, None);
            }
        }

        let icon_size = query_icon_size(hwnd);
        let light_theme = query_system_uses_light_theme();
        let Some(icons) = ThumbIcons::build(icon_size, light_theme) else {
            return false;
        };
        let taskbar = create_taskbar_list();

        let runtime = TaskbarRuntime {
            hwnd,
            wm_taskbar_created,
            dispatcher,
            taskbar,
            icons,
            icon_size,
            light_theme,
            buttons_added: false,
            has_media: false,
            is_playing: false,
            last_synced: None,
        };

        TASKBAR_STATE.with(|cell| {
            if let Ok(mut slot) = cell.try_borrow_mut() {
                *slot = Some(runtime);
            }
        });

        let ok = unsafe { SetWindowSubclass(hwnd_raw, taskbar_subclass_proc, TASKBAR_SUBCLASS_ID, 0) };
        if ok == 0 {
            TASKBAR_STATE.with(|cell| {
                if let Ok(mut slot) = cell.try_borrow_mut() {
                    *slot = None;
                }
            });
            return false;
        }

        // If the taskbar button already exists, add controls right away; otherwise
        // `TaskbarButtonCreated` or the next `sync()` will add them once Explorer is ready.
        flush_buttons(false, false);
        true
    }

    pub fn sync(hwnd_raw: isize, has_media: bool, is_playing: bool) {
        let updated = TASKBAR_STATE.with(|cell| {
            let Ok(mut slot) = cell.try_borrow_mut() else {
                return false;
            };
            let Some(rt) = slot.as_mut() else {
                return false;
            };
            if rt.hwnd.0 as isize != hwnd_raw {
                return false;
            }
            rt.has_media = has_media;
            rt.is_playing = is_playing;
            !rt.buttons_added || rt.last_synced != Some((has_media, is_playing))
        });

        if updated {
            flush_buttons(false, false);
        }
    }

    pub fn detach(hwnd_raw: isize) {
        if hwnd_raw != 0 {
            unsafe {
                let _ = RemoveWindowSubclass(hwnd_raw, taskbar_subclass_proc, TASKBAR_SUBCLASS_ID);
            }
        }
        TASKBAR_STATE.with(|cell| {
            if let Ok(mut slot) = cell.try_borrow_mut()
                && slot
                    .as_ref()
                    .is_some_and(|rt| rt.hwnd.0 as isize == hwnd_raw)
            {
                *slot = None;
            }
        });
    }

    unsafe extern "system" fn taskbar_subclass_proc(
        hwnd_raw: isize,
        msg: u32,
        wparam: usize,
        lparam: isize,
        _id: usize,
        _ref_data: usize,
    ) -> isize {
        if msg == WM_COMMAND
            && let Some(btn_id) = decode_thumbar_command(wparam)
        {
            let cmd = match btn_id {
                BTN_PREV => Some(WebCommand::PrevTrack),
                BTN_PLAY_PAUSE => Some(WebCommand::TogglePlay),
                BTN_NEXT => Some(WebCommand::NextTrack),
                _ => None,
            };
            if let Some(cmd) = cmd {
                let dispatcher = TASKBAR_STATE.with(|cell| {
                    cell.try_borrow()
                        .ok()
                        .and_then(|slot| slot.as_ref().map(|rt| rt.dispatcher.clone()))
                });
                if let Some(d) = dispatcher {
                    d.send_direct(cmd);
                }
                return 0;
            }
        }

        let is_taskbar_created = TASKBAR_STATE.with(|cell| {
            cell.try_borrow()
                .ok()
                .and_then(|slot| {
                    slot.as_ref()
                        .map(|rt| rt.wm_taskbar_created != 0 && msg == rt.wm_taskbar_created)
                })
                .unwrap_or(false)
        });
        if is_taskbar_created {
            flush_buttons(true, true);
            return unsafe { DefSubclassProc(hwnd_raw, msg, wparam, lparam) };
        }

        match msg {
            WM_SETTINGCHANGE | WM_DPICHANGED => {
                refresh_icons_if_needed(HWND(hwnd_raw as *mut c_void));
            }
            WM_NCDESTROY => {
                unsafe {
                    let _ =
                        RemoveWindowSubclass(hwnd_raw, taskbar_subclass_proc, TASKBAR_SUBCLASS_ID);
                }
                TASKBAR_STATE.with(|cell| {
                    if let Ok(mut slot) = cell.try_borrow_mut() {
                        *slot = None;
                    }
                });
            }
            _ => {}
        }

        unsafe { DefSubclassProc(hwnd_raw, msg, wparam, lparam) }
    }
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;

    #[test]
    fn decodes_thbn_clicked_commands() {
        assert_eq!(decode_thumbar_command((0x1800usize << 16) | BTN_PREV as usize), Some(BTN_PREV));
        assert_eq!(
            decode_thumbar_command((0x1800usize << 16) | BTN_PLAY_PAUSE as usize),
            Some(BTN_PLAY_PAUSE)
        );
        assert_eq!(decode_thumbar_command((0x1800usize << 16) | BTN_NEXT as usize), Some(BTN_NEXT));
        // Ordinary menu/accelerator WM_COMMAND (hiword != THBN_CLICKED) must be ignored
        assert_eq!(decode_thumbar_command(BTN_PREV as usize), None);
        assert_eq!(decode_thumbar_command((1usize << 16) | BTN_NEXT as usize), None);
    }

    #[test]
    fn encodes_null_terminated_utf16_tooltips() {
        let tip = encode_tooltip("Previous");
        let expected: Vec<u16> = "Previous".encode_utf16().collect();
        assert_eq!(&tip[..expected.len()], expected.as_slice());
        assert_eq!(tip[expected.len()], 0);

        let long = "a".repeat(300);
        let truncated = encode_tooltip(&long);
        assert_eq!(truncated[258], b'a' as u16);
        assert_eq!(truncated[259], 0);
    }

    #[test]
    fn renders_non_empty_symmetrical_glyphs() {
        for kind in [
            GlyphKind::Previous,
            GlyphKind::Play,
            GlyphKind::Pause,
            GlyphKind::Next,
        ] {
            let buf = render_glyph_bgra(kind, 24, (255, 255, 255));
            assert_eq!(buf.len(), 24 * 24 * 4);
            let opaque_count = buf.chunks_exact(4).filter(|px| px[3] > 0).count();
            assert!(opaque_count > 40, "glyph {kind:?} should have visible pixels");
            // Corners must remain transparent
            assert_eq!(buf[3], 0);
            assert_eq!(buf[buf.len() - 1], 0);
        }

        // Previous and Next must be exact horizontal mirrors of each other
        let size = 24usize;
        let prev = render_glyph_bgra(GlyphKind::Previous, size as u32, (255, 255, 255));
        let next = render_glyph_bgra(GlyphKind::Next, size as u32, (255, 255, 255));
        for y in 0..size {
            for x in 0..size {
                let p_idx = (y * size + x) * 4;
                let n_idx = (y * size + (size - 1 - x)) * 4;
                assert_eq!(prev[p_idx..p_idx + 4], next[n_idx..n_idx + 4]);
            }
        }
    }

    #[test]
    fn builds_and_destroys_win32_thumb_icons() {
        for light in [false, true] {
            for size in [16u32, 24, 32] {
                let icons = imp::ThumbIcons::build(size, light)
                    .expect("CreateIconIndirect should succeed for procedural media glyphs");
                icons.destroy();
            }
        }
    }
}
