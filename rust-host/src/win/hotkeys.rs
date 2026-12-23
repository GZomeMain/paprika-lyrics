//! Global hotkey registration via `global-hotkey` matching `core/hotkeys.py`:
//! - `Ctrl+[` -> nudge latency -50ms
//! - `Ctrl+]` -> nudge latency +50ms
//! - `Ctrl+Shift+T` -> toggle click-through (escape hatch)
//! - `Ctrl+Shift+M` -> toggle peek mode

use global_hotkey::hotkey::{Code, HotKey, Modifiers};
use global_hotkey::GlobalHotKeyManager;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HotkeyAction {
    LatencyDec,
    LatencyInc,
    ToggleClickThrough,
    TogglePeek,
}

#[derive(Debug, Clone)]
pub struct HotkeyBindings {
    pub sync_bound: bool,
    pub click_through_bound: bool,
    pub peek_bound: bool,
}

pub struct HotkeyController {
    manager: GlobalHotKeyManager,
    dec_hotkey: HotKey,
    inc_hotkey: HotKey,
    ct_hotkey: HotKey,
    peek_hotkey: HotKey,
    dec_id: u32,
    inc_id: u32,
    ct_id: u32,
    peek_id: u32,
    pub bindings: HotkeyBindings,
}

impl HotkeyController {
    pub fn new() -> Result<Self, Box<dyn std::error::Error>> {
        let manager = GlobalHotKeyManager::new()?;

        let dec_hotkey = HotKey::new(Some(Modifiers::CONTROL), Code::BracketLeft);
        let inc_hotkey = HotKey::new(Some(Modifiers::CONTROL), Code::BracketRight);
        let ct_hotkey = HotKey::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyT);
        let peek_hotkey = HotKey::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyM);

        let ok_dec = manager.register(dec_hotkey).is_ok();
        let ok_inc = manager.register(inc_hotkey).is_ok();
        let ok_ct = manager.register(ct_hotkey).is_ok();
        let ok_peek = manager.register(peek_hotkey).is_ok();

        let bindings = HotkeyBindings {
            sync_bound: ok_dec && ok_inc,
            click_through_bound: ok_ct,
            peek_bound: ok_peek,
        };

        if !bindings.sync_bound {
            eprintln!("[hotkeys] Ctrl+[ / Ctrl+] unavailable globally; in-window keys stay active.");
        }
        if !bindings.click_through_bound {
            eprintln!("[hotkeys] Ctrl+Shift+T unavailable; click-through stays disabled.");
        }
        if !bindings.peek_bound {
            eprintln!("[hotkeys] Ctrl+Shift+M unavailable; peek shortcut disabled.");
        }

        Ok(Self {
            manager,
            dec_id: dec_hotkey.id(),
            inc_id: inc_hotkey.id(),
            ct_id: ct_hotkey.id(),
            peek_id: peek_hotkey.id(),
            dec_hotkey,
            inc_hotkey,
            ct_hotkey,
            peek_hotkey,
            bindings,
        })
    }

    pub fn map_id(&self, id: u32) -> Option<HotkeyAction> {
        if id == self.dec_id {
            Some(HotkeyAction::LatencyDec)
        } else if id == self.inc_id {
            Some(HotkeyAction::LatencyInc)
        } else if id == self.ct_id {
            Some(HotkeyAction::ToggleClickThrough)
        } else if id == self.peek_id {
            Some(HotkeyAction::TogglePeek)
        } else {
            None
        }
    }
}

impl Drop for HotkeyController {
    fn drop(&mut self) {
        let _ = self.manager.unregister(self.dec_hotkey);
        let _ = self.manager.unregister(self.inc_hotkey);
        let _ = self.manager.unregister(self.ct_hotkey);
        let _ = self.manager.unregister(self.peek_hotkey);
    }
}
