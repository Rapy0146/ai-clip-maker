import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

async function start() {
  // In a plain browser during development, talk to the dev bridge instead.
  if (import.meta.env.DEV && !(window as any).__TAURI_INTERNALS__) {
    (await import("./dev/bridgeShim")).installBridgeShim();
  }
  (await import("./lib/fonts")).registerFonts();
  const { App } = await import("./App");
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
void start();
