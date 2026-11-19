// DEVELOPMENT ONLY. When the UI is opened in a normal browser (not inside the
// Tauri window), route Tauri calls to the dev bridge (src-tauri/src/devbridge.rs)
// so the real backend can be tested end-to-end. Never active in the app itself.
const BRIDGE = "http://127.0.0.1:1421";

type Cb = (payload: unknown) => void;

export function installBridgeShim() {
  const callbacks = new Map<number, Cb>();
  const listeners = new Map<string, Set<number>>();
  let nextId = 1;
  const emit = (event: string, payload: unknown) => {
    for (const id of listeners.get(event) ?? []) callbacks.get(id)?.({ event, id, payload });
  };

  // Job events: poll the queue and emit changes, like the real app does.
  const seen = new Map<string, string>();
  setInterval(async () => {
    try {
      const r = await fetch(`${BRIDGE}/invoke/jobs_list`, { method: "POST", body: "{}" });
      const jobs = (await r.json()) as any[];
      for (const j of jobs) {
        const key = JSON.stringify([j.status, j.progress, j.message]);
        if (seen.get(j.id) !== key) {
          seen.set(j.id, key);
          emit("job-update", j);
        }
      }
    } catch {
      /* bridge not running */
    }
  }, 250);

  const local: Record<string, (a: any) => unknown> = {
    "plugin:event|listen": (a) => {
      const set = listeners.get(a.event) ?? new Set();
      set.add(a.handler);
      listeners.set(a.event, set);
      return a.handler;
    },
    "plugin:event|unlisten": (a) => { for (const s of listeners.values()) s.delete(a.eventId); },
    "plugin:dialog|open": (a) => {
      const preset = (window as any).__DEV_NEXT_PICK__;
      if (preset !== undefined) { (window as any).__DEV_NEXT_PICK__ = undefined; return preset; }
      const v = window.prompt(`[dev] ${a.options?.title ?? "Путь"} (несколько — через ;)`);
      if (!v) return null;
      return a.options?.multiple ? v.split(";").map((s) => s.trim()) : v.trim();
    },
    "plugin:dialog|save": (a) => {
      const preset = (window as any).__DEV_NEXT_PICK__;
      if (preset !== undefined) { (window as any).__DEV_NEXT_PICK__ = undefined; return preset; }
      return window.prompt(`[dev] Сохранить как`, a.options?.defaultPath ?? "") || null;
    },
    "plugin:dialog|confirm": (a) => (window as any).__DEV_AUTO_CONFIRM__ ?? window.confirm(a.message),
    "plugin:dialog|ask": (a) => window.confirm(a.message),
    // confirm()/ask() are message() with buttons; return the label of the button "pressed".
    "plugin:dialog|message": (a) => {
      const b = a.buttons;
      const [ok, cancel] = b?.OkCancelCustom ?? (b === "OkCancel" ? ["Ok", "Cancel"] : b === "YesNo" ? ["Yes", "No"] : [null, null]);
      if (!ok) { window.alert(a.message); return "Ok"; }
      const yes = (window as any).__DEV_AUTO_CONFIRM__ ?? window.confirm(a.message);
      return yes ? ok : cancel;
    },
    "plugin:opener|reveal_item_in_dir": (a) => console.info("[dev] reveal", a),
    "plugin:opener|open_path": (a) => console.info("[dev] open", a),
  };

  (window as any).__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    transformCallback(cb: Cb) {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    },
    unregisterCallback(id: number) { callbacks.delete(id); },
    convertFileSrc(path: string) { return `${BRIDGE}/file?path=${encodeURIComponent(path)}`; },
    async invoke(cmd: string, args: any = {}) {
      if (cmd in local) return local[cmd](args);
      if (cmd.startsWith("plugin:")) { console.info("[dev] ignored", cmd, args); return null; }
      const r = await fetch(`${BRIDGE}/invoke/${cmd}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args ?? {}) });
      const data = await r.json();
      if (!r.ok) throw data;
      return data;
    },
  };
  (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  console.info("[dev] Tauri bridge shim active →", BRIDGE);
}
