// theme(): every color by name, worked out from a theme file's palette, as
// herdr-app src/settings.rs `resolve()` does at a5b0c75000d0 (lines 302-360).

const n = (hex) => parseInt(hex.slice(1, 7), 16);
const hex = (c) => `#${c.toString(16).padStart(6, "0")}`;
const mix = (a, b, t) => [16, 8, 0].reduce((acc, s) => {
  const [x, y] = [(a >> s) & 255, (b >> s) & 255];
  return acc | (Math.round(x * (1 - t) + y * t) << s);
}, 0);
const isLight = (c) => {
  const ch = (s) => ((c >> s) & 255) / 255;
  return 0.2126 * ch(16) + 0.7152 * ch(8) + 0.0722 * ch(0) > 0.5;
};

/** `file`: a themes/*.json palette ({ background, foreground, selection, cursor, ansi, status? }). */
export function resolveTheme(file) {
  const bg = n(file.background);
  const ansi = file.ansi.map(n);
  const light = isLight(bg);
  const fg = light ? 0x1b1b1e : 0xeeeeef;
  const [working, blocked, done] = file.status ? file.status.map(n) : [ansi[3], ansi[1], ansi[4]];
  const [popover, raised, hover, selected, border, input, canvas, chrome] = light
    ? [hex(bg), hex(mix(bg, 0, 0.035)), "#0000000c", "#00000012", "#00000017", "#00000026", mix(bg, 0xe8e8e2, 0.2), mix(bg, 0xe8e8e2, 0.6)]
    : [hex(mix(bg, 0xffffff, 0.06)), hex(mix(bg, 0xffffff, 0.09)), "#ffffff0e", "#ffffff17", "#ffffff18", "#ffffff24", mix(bg, 0, 0.16), mix(bg, 0, 0.32)];
  const t = {
    background: hex(bg), terminal_foreground: file.foreground, foreground: hex(fg), surface: hex(bg),
    canvas: hex(canvas), chrome: hex(chrome), popover, raised, hover, selected, border, input,
    muted: hex(mix(bg, fg, light ? 0.66 : 0.6)), dim: hex(mix(bg, fg, light ? 0.56 : 0.38)),
    accent: hex(ansi[4]), accent_foreground: hex(bg), solid: hex(fg),
    solid_foreground: hex(light ? 0xffffff : mix(bg, 0, 0.28)), ring: hex(mix(bg, fg, 0.7)),
    selection: file.selection, cursor: file.cursor ?? file.foreground,
    working: hex(working), blocked: hex(blocked), done: hex(done),
    idle: hex(mix(bg, fg, 0.38)), unknown: hex(mix(bg, fg, 0.38)),
  };
  ansi.forEach((c, i) => (t[`ansi${i}`] = hex(c)));
  return t;
}
