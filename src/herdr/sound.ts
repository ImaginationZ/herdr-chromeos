// herdr-app's sound.rs for the page: `done` and `blocked` play the bundled
// MP3s (scripts/app-bundle.ts copies them to /sounds/). A custom file
// (settings.json `sounds.done`, `sounds.blocked`, or a path) is cut, so every
// name but `done` plays the `blocked` sound, as sound.rs falls back to the
// bundled one. Where the page has no Audio (tests), it does nothing.

const FILES: Record<string, string> = { done: "/sounds/done.mp3", blocked: "/sounds/request.mp3" };

export function play(sound: string): void {
  if (typeof Audio === "undefined") return;
  const audio = new Audio(FILES[sound === "done" ? "done" : "blocked"]);
  audio.play().catch((e) => console.warn(`sound ${sound}: ${e}`));
}
