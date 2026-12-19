// Port of herdr-app src/settings.rs at a5b0c75000d0: the presets, theme
// files, `resolve()` (every color by name), the person's settings.json and
// `Settings::compose` (the shown layout's look over the person's choices
// over Herdr's defaults). Terminal fonts are the app's to check, so the
// font family is passed on as written.
// herdr-app is Apache-2.0, by its authors; this port is part of herdr-chromeos.

export interface Palette {
  background: number;
  foreground: number;
  selection: number;
  cursor: number | null;
  ansi: number[];
  status: [number, number, number] | null;
}

const DARK_STATUS: [number, number, number] = [0xe5c07b, 0xf0705f, 0x76a8ff];

const PRESET: Record<string, Palette> = {
  graphite: {
    background: 0x17191d, foreground: 0xd2d4d9, selection: 0x394454, cursor: null, status: DARK_STATUS,
    ansi: [0x45484f, 0xdc8c95, 0xa6bd91, 0xd8be87, 0x96b2d7, 0xb5a2ce, 0x8cbdc3, 0xd2d4d9, 0x818793, 0xf0a5ad, 0xbad5a2, 0xead2a1, 0xb0cbef, 0xcbb7e6, 0xa4d5db, 0xf0f0f2],
  },
  ink: {
    background: 0x111720, foreground: 0xcdd6e4, selection: 0x344861, cursor: null, status: DARK_STATUS,
    ansi: [0x414b5a, 0xe58c9a, 0x89c5aa, 0xd9be82, 0x91b6ee, 0xb9a0e2, 0x85c4d0, 0xcdd6e4, 0x7f91a7, 0xf5a5b2, 0xa5dec3, 0xedd39c, 0xaccbfa, 0xd0b7f4, 0xa0dce5, 0xf0f5fc],
  },
  moss: {
    background: 0x151c19, foreground: 0xcdd7ce, selection: 0x354a40, cursor: null, status: DARK_STATUS,
    ansi: [0x435248, 0xdf978d, 0xa0c4a2, 0xd4bc8b, 0x99b9cd, 0xbba4c8, 0x8bbdb5, 0xcdd7ce, 0x82968a, 0xf1afa3, 0xb8dab9, 0xe9d2a5, 0xb1d0e2, 0xd1bddc, 0xa4d6ca, 0xeff5ee],
  },
  paper: {
    background: 0xffffff, foreground: 0x25272c, selection: 0xcfdcf5, cursor: 0x25272c, status: [0x9a6700, 0xc93c2c, 0x2f6fe4],
    ansi: [0x25272c, 0xc62a2a, 0x1a7f37, 0x8f5d00, 0x1f62d0, 0x7a45c8, 0x0f6f74, 0x5f6068, 0x7b7e87, 0xd1242f, 0x1f883d, 0x9a6700, 0x0969da, 0x8250df, 0x1b7c83, 0x111214],
  },
};

export const PRESETS = ["graphite", "ink", "moss", "paper"];
export const DEFAULT_DARK = "graphite";
export const DEFAULT_LIGHT = "paper";
export const DEFAULT_FONT = "JetBrains Mono";

const hex = (c: number) => `#${c.toString(16).padStart(6, "0")}`;
const mix = (a: number, b: number, t: number) =>
  [16, 8, 0].reduce((acc, s) => {
    const [x, y] = [(a >> s) & 255, (b >> s) & 255];
    return acc | (Math.round(x * (1 - t) + y * t) << s);
  }, 0);
export const isLight = (c: number) => {
  const ch = (s: number) => ((c >> s) & 255) / 255;
  return 0.2126 * ch(16) + 0.7152 * ch(8) + 0.0722 * ch(0) > 0.5;
};
const parseHex = (v: string) => /^#?[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(v.trim());

/** `parse_theme_file`: a themes/<name>.json palette and its own colors. */
export function parseThemeFile(name: string, text: string): [Palette, Record<string, string>] {
  let f;
  try {
    f = JSON.parse(text);
  } catch (e) {
    throw new Error(`themes/${name}.json: ${(e as Error).message}`);
  }
  const c = (k: string, v: unknown) => {
    const h = String(v ?? "").trim().replace(/^#+/, "");
    if (!/^[0-9a-fA-F]{6}$/.test(h)) throw new Error(`themes/${name}.json: ${k} ${JSON.stringify(v)} is not #rrggbb`);
    return parseInt(h, 16);
  };
  const ansi = new Array(16).fill(0);
  (f.ansi ?? []).forEach((v: string, i: number) => (ansi[i] = c(`ansi[${i}]`, v)));
  const colors: Record<string, string> = f.colors ?? {};
  for (const [k, v] of Object.entries(colors)) {
    if (!parseHex(v)) throw new Error(`themes/${name}.json: colors.${k}: ${JSON.stringify(v)} is not #rrggbb or #rrggbbaa`);
  }
  const p: Palette = { background: c("background", f.background), foreground: c("foreground", f.foreground), selection: c("selection", f.selection), cursor: f.cursor ? c("cursor", f.cursor) : null, ansi, status: null };
  return [p, colors];
}

/** `palette`: a preset, else themes/<name>.json from the app's home (`read` gives its text or null). */
export function palette(name: string, read: (path: string) => string | null): [Palette, Record<string, string>] {
  const p = PRESET[name];
  if (p) return [p, {}];
  const text = read(`themes/${name}.json`);
  if (text === null) throw new Error(`theme ${JSON.stringify(name)} is not one of ${PRESETS.join(", ")} and there is no themes/${name}.json`);
  return parseThemeFile(name, text);
}

export const themeExists = (name: string, read: (path: string) => string | null) => {
  try {
    palette(name, read);
    return true;
  } catch {
    return false;
  }
};

export type Theme = Record<string, string>;

/** `resolve`: the panel colors around a palette, then the overrides. */
export function resolve(p: Palette, overrides: Record<string, string>): Theme {
  const bg = p.background;
  const light = isLight(bg);
  const fg = light ? 0x1b1b1e : 0xeeeeef;
  const [working, blocked, done] = p.status ?? [p.ansi[3]!, p.ansi[1]!, p.ansi[4]!];
  const [popover, raised, hover, selected, border, input, canvas, chrome] = light
    ? [hex(bg), hex(mix(bg, 0, 0.035)), "#0000000c", "#00000012", "#00000017", "#00000026", mix(bg, 0xe8e8e2, 0.2), mix(bg, 0xe8e8e2, 0.6)]
    : [hex(mix(bg, 0xffffff, 0.06)), hex(mix(bg, 0xffffff, 0.09)), "#ffffff0e", "#ffffff17", "#ffffff18", "#ffffff24", mix(bg, 0, 0.16), mix(bg, 0, 0.32)];
  const t: Theme = {
    background: hex(bg), terminal_foreground: hex(p.foreground), foreground: hex(fg), surface: hex(bg),
    canvas: hex(canvas as number), chrome: hex(chrome as number), popover: popover as string, raised: raised as string,
    hover: hover as string, selected: selected as string, border: border as string, input: input as string,
    muted: hex(mix(bg, fg, light ? 0.66 : 0.6)), dim: hex(mix(bg, fg, light ? 0.56 : 0.38)),
    accent: hex(p.ansi[4]!), accent_foreground: hex(bg), solid: hex(fg),
    solid_foreground: hex(light ? 0xffffff : mix(bg, 0, 0.28)), ring: hex(mix(bg, fg, 0.7)),
    selection: hex(p.selection), cursor: hex(p.cursor ?? p.foreground),
    working: hex(working), blocked: hex(blocked), done: hex(done),
    idle: hex(mix(bg, fg, 0.38)), unknown: hex(mix(bg, fg, 0.38)),
  };
  p.ansi.forEach((c, i) => (t[`ansi${i}`] = hex(c)));
  // BTreeMap order, as the Rust's Theme serializes.
  return Object.fromEntries(Object.entries({ ...t, ...overrides }).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export type ThemeChoice = string | { light: string; dark: string };
const pick = (c: ThemeChoice, dark: boolean) => (typeof c === "string" ? c : dark ? c.dark : c.light);

/** settings.json, with Herdr's defaults for what it leaves out. */
export interface Person {
  zoom: number;
  sounds: { enabled: boolean; done?: string; blocked?: string };
  font?: string;
  font_size?: number;
  font_weight?: number;
  font_weight_bold?: number;
  font_ligatures: boolean;
  terminal_rtl: boolean;
  terminal_line_height: number;
  terminal_cell_width: number;
  terminal_scroll_speed: number;
  ui_font?: string;
  telemetry: boolean;
  clipboard_write: boolean;
  copy_on_select: boolean;
  pane_scrollbars: boolean;
  minimum_contrast: number;
  option_as_alt: string;
  appearance: "system" | "light" | "dark";
  /** Settings > Alerts > Show notifications (herdr-app b0e6d7d): in the window (absent) or the system's. */
  notifications?: "in_app" | "system";
  theme?: ThemeChoice;
  colors: Record<string, string>;
  layouts: unknown;
  [rest: string]: unknown;
}

export const defaultPerson = (): Person => ({
  zoom: 1, sounds: { enabled: true }, font_ligatures: false, terminal_rtl: false, terminal_line_height: 1, terminal_cell_width: 1,
  terminal_scroll_speed: 1, telemetry: true, clipboard_write: true, copy_on_select: true, pane_scrollbars: true, minimum_contrast: 1,
  option_as_alt: "auto", appearance: "system", colors: {}, layouts: null,
});

/** `parse_person`: settings.json over the defaults; an error says why it can't be read. */
export function parsePerson(text: string | null): Person {
  if (text === null || text.trim() === "") return defaultPerson();
  const v = JSON.parse(text);
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("settings.json: expected an object");
  return { ...defaultPerson(), ...v, sounds: { enabled: true, ...(v.sounds ?? {}) } };
}

/** A layout root's `look` (layout.rs Look), as far as Settings::compose reads it. */
export interface Look {
  theme?: ThemeChoice;
  colors?: Record<string, string>;
  font?: string;
  font_size?: number;
  font_weight?: number;
  font_weight_bold?: number;
  terminal_line_height?: number;
  terminal_cell_width?: number;
  terminal_scroll_speed?: number;
  ui_font?: string;
  terminal_padding?: [number, number];
  terminal_opacity?: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** `Settings::compose`: what the app runs with, as settings() gives it to mods. */
export function compose(person: Person, look: Look, systemDark: boolean) {
  const dark = person.appearance === "light" ? false : person.appearance === "dark" ? true : systemDark;
  const choice = look.theme ?? person.theme;
  const [themeLight, themeDark] = choice ? [pick(choice, false), pick(choice, true)] : [DEFAULT_LIGHT, DEFAULT_DARK];
  return {
    font_family: look.font ?? person.font ?? DEFAULT_FONT,
    font_size: look.font_size ?? person.font_size ?? 14,
    font_weight: look.font_weight ?? person.font_weight ?? 500,
    font_weight_bold: look.font_weight_bold ?? person.font_weight_bold ?? 700,
    font_ligatures: person.font_ligatures,
    terminal_rtl: person.terminal_rtl,
    terminal_line_height: clamp(look.terminal_line_height ?? person.terminal_line_height, 0.8, 2),
    terminal_cell_width: clamp(look.terminal_cell_width ?? person.terminal_cell_width, 0.8, 2),
    terminal_scroll_speed: clamp(look.terminal_scroll_speed ?? person.terminal_scroll_speed, 0.1, 5),
    ui_font_family: look.ui_font ?? person.ui_font ?? "Geist",
    ui_font_size: 13,
    zoom: person.zoom,
    theme: dark ? themeDark : themeLight,
    theme_light: themeLight,
    theme_dark: themeDark,
    dark,
    colors: { ...person.colors, ...(look.colors ?? {}) },
    pane_scrollbars: person.pane_scrollbars,
    terminal_padding: look.terminal_padding ?? [10, 6],
    terminal_opacity: clamp(look.terminal_opacity ?? 1, 0, 1),
    clipboard_write: person.clipboard_write,
    copy_on_select: person.copy_on_select,
    minimum_contrast: person.minimum_contrast,
    option_as_alt: person.option_as_alt,
    sounds: person.sounds,
  };
}

export type Settings = ReturnType<typeof compose>;

/** `settings::set`'s theme: the settings' theme (graphite when it can't be read), its colors, the settings' colors. */
export function themeOf(s: Settings, read: (path: string) => string | null): Theme {
  let p: Palette;
  let colors: Record<string, string>;
  try {
    [p, colors] = palette(s.theme, read);
  } catch {
    [p, colors] = [PRESET.graphite!, {}];
  }
  return resolve(p, { ...colors, ...s.colors });
}
