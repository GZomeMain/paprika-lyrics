//! System tray icon and context menu via `tray-icon` + `muda`.

use muda::{CheckMenuItem, Menu, MenuId, MenuItem, PredefinedMenuItem};
use std::path::PathBuf;
use tray_icon::{Icon, TrayIcon, TrayIconBuilder};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayAction {
    ToggleVisible,
    ToggleClickThrough,
    ToggleMini,
    ToggleOnTop,
    OpenSettings,
    Quit,
}

pub struct TrayController {
    _tray: TrayIcon,
    item_visible: MenuItem,
    item_click_through: CheckMenuItem,
    item_mini: CheckMenuItem,
    item_ontop: CheckMenuItem,
    id_visible: MenuId,
    id_click_through: MenuId,
    id_mini: MenuId,
    id_ontop: MenuId,
    id_settings: MenuId,
    id_quit: MenuId,
}

impl TrayController {
    pub fn new(
        click_through_allowed: bool,
        visible: bool,
        click_through: bool,
        mini: bool,
        ontop: bool,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let menu = Menu::new();
        let item_visible = MenuItem::new(
            if visible { "Hide Overlay" } else { "Show Overlay" },
            true,
            None,
        );
        let item_click_through = CheckMenuItem::new(
            "Click-Through",
            click_through_allowed || click_through,
            click_through,
            None,
        );
        let item_mini = CheckMenuItem::new("Mini Player", true, mini, None);
        let item_ontop = CheckMenuItem::new("Always on Top", true, ontop, None);
        let item_settings = MenuItem::new("Open Settings", true, None);
        let item_quit = MenuItem::new("Quit", true, None);

        let id_visible = item_visible.id().clone();
        let id_click_through = item_click_through.id().clone();
        let id_mini = item_mini.id().clone();
        let id_ontop = item_ontop.id().clone();
        let id_settings = item_settings.id().clone();
        let id_quit = item_quit.id().clone();

        menu.append(&item_visible)?;
        menu.append(&item_click_through)?;
        menu.append(&item_mini)?;
        menu.append(&item_ontop)?;
        menu.append(&PredefinedMenuItem::separator())?;
        menu.append(&item_settings)?;
        menu.append(&PredefinedMenuItem::separator())?;
        menu.append(&item_quit)?;

        let mut builder = TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_tooltip("Paprika Lyrics");
        if let Some(icon) = load_tray_icon() {
            builder = builder.with_icon(icon);
        }
        let tray = builder.build()?;

        Ok(Self {
            _tray: tray,
            item_visible,
            item_click_through,
            item_mini,
            item_ontop,
            id_visible,
            id_click_through,
            id_mini,
            id_ontop,
            id_settings,
            id_quit,
        })
    }

    pub fn map_menu_id(&self, id: &MenuId) -> Option<TrayAction> {
        if id == &self.id_visible {
            Some(TrayAction::ToggleVisible)
        } else if id == &self.id_click_through {
            Some(TrayAction::ToggleClickThrough)
        } else if id == &self.id_mini {
            Some(TrayAction::ToggleMini)
        } else if id == &self.id_ontop {
            Some(TrayAction::ToggleOnTop)
        } else if id == &self.id_settings {
            Some(TrayAction::OpenSettings)
        } else if id == &self.id_quit {
            Some(TrayAction::Quit)
        } else {
            None
        }
    }

    pub fn sync_state(&self, visible: bool, click_through: bool, mini: bool, ontop: bool) {
        self.item_visible
            .set_text(if visible { "Hide Overlay" } else { "Show Overlay" });
        self.item_click_through.set_checked(click_through);
        self.item_mini.set_checked(mini);
        self.item_ontop.set_checked(ontop);
    }
}

fn load_tray_icon() -> Option<Icon> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let beside = dir.join("assets").join("icon.ico");
            if beside.is_file() {
                if let Ok(icon) = Icon::from_path(beside, None) {
                    return Some(icon);
                }
            }
        }
    }
    let manifest_ico = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../assets/icon.ico");
    if manifest_ico.is_file() {
        if let Ok(icon) = Icon::from_path(manifest_ico, None) {
            return Some(icon);
        }
    }
    Icon::from_resource(1, None).ok()
}
