// Register the bundled subtitle fonts for the UI (style previews, pickers).
import { FONTS } from "./subtitles";

const urls = import.meta.glob("../../src-tauri/resources/fonts/*.ttf", { query: "?url", import: "default", eager: true }) as Record<string, string>;

export function registerFonts() {
  const css = FONTS.map((f) => {
    const url = Object.entries(urls).find(([k]) => k.endsWith("/" + f.file))?.[1];
    return url ? `@font-face{font-family:"${f.family}";src:url("${url}") format("truetype");font-weight:${f.bold ? 700 : 400};font-display:swap}` : "";
  }).join("\n");
  const el = document.createElement("style");
  el.textContent = css;
  document.head.appendChild(el);
}
