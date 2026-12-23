/**
 * Ambient TypeScript/JSDoc declarations for Paprika Lyrics WebView2 frontend.
 * Zero runtime footprint — consumed solely by `tsc --noEmit`.
 */

interface PyWebViewApi {
  // Window & chrome
  minimize?(): Promise<void> | void;
  close?(): Promise<void> | void;
  begin_drag?(): Promise<void> | void;
  set_always_on_top?(enabled: boolean): Promise<boolean> | boolean;
  toggle_fullscreen?(): Promise<boolean> | boolean;
  set_mini_mode?(enabled: boolean): Promise<boolean> | boolean;
  set_window_alpha?(alpha: number): Promise<void> | void;
  set_hover_fade?(enabled: boolean): Promise<void> | void;
  set_click_through?(enabled: boolean): Promise<boolean> | boolean;
  resize_window?(width: number, height: number, dir: string): Promise<void> | void;
  save_window_size?(width: number, height: number): Promise<void> | void;

  // Hotkeys, links, cache, startup, updates
  get_hotkey_binding?(): Promise<{ bound?: boolean; label?: string; [key: string]: unknown }>;
  open_external_url?(url: string): Promise<boolean> | boolean;
  clear_lyrics_cache?(): Promise<{ ok?: boolean; [key: string]: unknown }>;
  get_start_with_windows?(): Promise<boolean> | boolean;
  set_start_with_windows?(enabled: boolean): Promise<{ ok?: boolean; enabled?: boolean; error?: string }>;
  get_update_status?(): Promise<UpdateStatus>;
  check_for_updates?(): Promise<UpdateStatus>;

  // Transport & sync
  toggle_playback?(): Promise<void> | void;
  skip_next?(): Promise<void> | void;
  skip_previous?(): Promise<void> | void;
  seek_position?(targetMs: number): Promise<void> | void;
  save_latency?(trackKey: string, offsetMs: number): Promise<void> | void;

  // Fonts
  font_list?(): Promise<unknown>;
  font_data?(file: string): Promise<unknown>;
  font_adopt?(entries: unknown): Promise<unknown>;
  font_import?(): Promise<unknown>;
  font_remove?(file: string): Promise<unknown>;
  font_reveal?(file: string): Promise<unknown>;

  // Local TTML library
  ttml_list?(...args: unknown[]): Promise<unknown>;
  ttml_import?(): Promise<unknown>;
  ttml_rescan?(): Promise<unknown>;
  ttml_reveal?(file: string): Promise<unknown>;
  ttml_bind?(...args: unknown[]): Promise<unknown>;
  ttml_set_enabled?(...args: unknown[]): Promise<unknown>;
  ttml_remove?(...args: unknown[]): Promise<unknown>;

  // Spicy Lyrics API key
  get_spicy_api_key?(): Promise<unknown>;
  set_spicy_api_key?(key: string): Promise<unknown>;

  // Lyric provider settings
  get_provider_settings?(): Promise<unknown>;
  set_provider_settings?(prefs: unknown, clearCache?: boolean): Promise<unknown>;
  reset_provider_settings?(): Promise<unknown>;

  // Profiles & source lock
  get_profiles?(): Promise<unknown>;
  save_profiles?(data: unknown): Promise<unknown>;
  lock_source?(sourceKey: string): Promise<unknown>;
  unlock_source?(): Promise<unknown>;

  // Opt-in WASAPI loopback audio reactivity
  set_audio_reactive?(enabled: boolean): Promise<{ ok?: boolean; enabled?: boolean; status?: string }>;
  get_audio_reactive_status?(): Promise<{ status?: string }>;
  set_window_hidden?(hidden: boolean): Promise<void> | void;

  // Customization engine
  customization_get_state?(): Promise<unknown>;
  customization_save_state?(state: unknown): Promise<unknown>;
  customization_list_presets?(): Promise<unknown>;
  customization_apply_preset?(presetId: string): Promise<unknown>;
  customization_save_preset?(name: string, state: unknown): Promise<unknown>;
  customization_update_preset?(presetId: string, name?: string, state?: unknown): Promise<unknown>;
  customization_delete_preset?(presetId: string): Promise<unknown>;
  customization_export_preset?(presetId: string): Promise<unknown>;
  customization_import_preset?(jsonStr: string): Promise<unknown>;
}

interface UpdateStatus {
  status?: string;
  current_version?: string;
  latest_version?: string | null;
  update_available?: boolean;
  release_url?: string;
}

interface TrackBundle {
  trackKey?: string;
  key?: string;
  title?: string;
  artist?: string;
  cover?: string | null;
  coverIsRemote?: boolean;
  durationMs?: number | null;
  lyrics?: unknown;
  attribution?: unknown;
  diagnostics?: unknown;
  playing?: boolean;
  latencyMs?: number;
  [key: string]: unknown;
}

interface SecondaryLinePatch {
  index: number;
  transliteration?: string;
  translation?: string;
}

interface AudioFrame {
  sub: number;
  mid: number;
  high: number;
  flux: number;
  active: boolean;
}

interface CustomizationEngineApi {
  get?(path: string, fallback?: unknown): unknown;
  set?(path: string, value: unknown): void;
  reset?(): void;
  modules?: Record<string, unknown>;
  [key: string]: unknown;
}

interface WryIpc {
  postMessage(message: string): void;
}

interface Window {
  ipc?: WryIpc;
  __paprikaIpcResolve?(id: number | string, ok: boolean, payload?: unknown): void;
  pywebview?: {
    api?: PyWebViewApi;
  };
  customization?: CustomizationEngineApi;
  customizationModules?: Record<string, Record<string, unknown>>;
  renderCustomizationPanel?(): void;
  syncCustomizationSettingsUI?(): void;

  // Python -> JS IPC contract (preserved verbatim)
  setAlwaysOnTop?(enabled: boolean): void;
  setHoverFadeInside?(inside: boolean): void;
  setClickThrough?(enabled: boolean): void;
  setCoverArt?(src: string | null, isRemote?: boolean): void;
  setTrackDuration?(durationMs: number | null): void;
  setTransportState?(state: unknown): void;
  transportResult?(payload: unknown): void;
  showLoading?(title?: string, artist?: string): void;
  applyTrackBundle?(bundle: TrackBundle): void;
  applySecondaryLines?(trackKey: string, patches: SecondaryLinePatch[]): void;
  applyAudioFrame?(frame: AudioFrame): void;
  setPlaybackState?(playing: boolean): void;
  syncPlayhead?(posMs: number, mode?: string): void;
  adjustLatency?(deltaMs: number): void;
  toggleSettings?(e?: Event): void;
  openSettings?(open?: boolean, tab?: string): void;
  setUpdateStatus?(status: UpdateStatus): void;
  setMiniMode?(on: boolean): void;
}
