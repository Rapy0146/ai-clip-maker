import { useEffect, useState } from "react";
import { open as openDialog, confirm } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Gauge, HardDrive, Wrench, FolderOpen, RotateCcw, CheckCircle2, XCircle, MonitorPlay } from "lucide-react";
import { api, errorText } from "../lib/api";
import { useUi, toast } from "../store/ui";
import { useProject } from "../store/project";
import { ensureMediaReady } from "../lib/importer";
import { formatBytes } from "../lib/time";
import { Seg } from "../components/ui";
import type { PerformanceMode } from "../lib/types";

const MODES: Record<PerformanceMode, string> = {
  fast: "Минимальная нагрузка: копии для просмотра в 720p — меньше нагрев и место на диске.",
  balanced: "Копии для просмотра в 1080p. Рекомендуется для MacBook Air.",
  quality: "Копии для просмотра до 1440p — чётче превью, больше места на диске.",
};

export function SettingsPage() {
  const settings = useUi((s) => s.settings);
  const setSettings = useUi((s) => s.setSettings);
  const project = useProject((s) => s.project);
  const info = useUi((s) => s.appInfo);
  const [cacheAll, setCacheAll] = useState<number | null>(null);
  const [cacheProject, setCacheProject] = useState<number | null>(null);

  const refreshCache = () => {
    void api.cacheSize(null).then(setCacheAll);
    if (project) void api.cacheSize(project.id).then(setCacheProject);
  };
  useEffect(() => {
    void useUi.getState().loadAppInfo(true);
    refreshCache();
  }, [project?.id]); // eslint-disable-line

  const clear = async (scope: "project" | "all") => {
    const ok = await confirm(
      "Будут удалены копии для просмотра и превью. Исходные видео, проекты и готовые ролики не затрагиваются. Копии для открытого проекта будут созданы заново автоматически.",
      { title: "Очистить временные файлы?", kind: "warning", okLabel: "Очистить", cancelLabel: "Отмена" },
    );
    if (!ok) return;
    try {
      await api.cacheClear(scope === "project" ? project!.id : null);
      toast("Временные файлы удалены", "success");
      refreshCache();
      if (project) void ensureMediaReady();
    } catch (e) {
      toast(errorText(e), "error");
    }
  };

  return (
    <div className="page">
      <div className="page-head"><div><h1>Настройки</h1><p>Производительность, хранилище и компоненты приложения.</p></div></div>
      <div className="settings-grid">
        <div className="card pad">
          <h3><Gauge size={15} /> Режим производительности</h3>
          <Seg<PerformanceMode> value={settings.performanceMode} onChange={(v) => setSettings({ performanceMode: v })}
            options={[{ value: "fast", label: "Быстрый" }, { value: "balanced", label: "Сбалансированный" }, { value: "quality", label: "Максимальное качество" }]} />
          <p className="muted small" style={{ marginBottom: 0 }}>{MODES[settings.performanceMode]} Качество итогового экспорта от режима не зависит — его задают настройки экспорта.</p>
        </div>

        <div className="card pad">
          <h3><FolderOpen size={15} /> Папка экспорта по умолчанию</h3>
          <div className="row">
            <div className="input grow mono ellipsis" style={{ display: "flex", alignItems: "center" }}>{settings.defaultExportDir ?? info?.exportsDir ?? "…"}</div>
            <button className="btn" onClick={async () => {
              const d = await openDialog({ directory: true, title: "Папка экспорта по умолчанию" });
              if (typeof d === "string") setSettings({ defaultExportDir: d });
            }}>Выбрать</button>
            {settings.defaultExportDir && <button className="btn icon ghost" title="Сбросить" onClick={() => setSettings({ defaultExportDir: null })}><RotateCcw size={14} /></button>}
          </div>
          <p className="faint small" style={{ marginBottom: 0 }}>Для каждого проекта создаётся подпапка с его названием. Проект может задать свою папку на экране «Экспорт».</p>
        </div>

        <div className="card pad">
          <h3><MonitorPlay size={15} /> YouTube</h3>
          <label className="field">Использовать вход из браузера
            <select className="select" style={{ maxWidth: 320 }} value={settings.ytCookiesBrowser ?? ""} onChange={(e) => setSettings({ ytCookiesBrowser: e.target.value || null })}>
              <option value="">Выключено (анонимно)</option>
              <option value="safari">Safari</option>
              <option value="chrome">Google Chrome</option>
              <option value="firefox">Firefox</option>
              <option value="brave">Brave</option>
              <option value="edge">Microsoft Edge</option>
              <option value="chromium">Chromium</option>
              <option value="opera">Opera</option>
              <option value="vivaldi">Vivaldi</option>
            </select>
          </label>
          <p className="faint small" style={{ marginBottom: 0 }}>
            YouTube иногда требует подтвердить, что вы не бот, и не отдаёт видео анонимно. Если включить эту опцию, загрузчик (yt-dlp) прочитает
            ваш вход в YouTube из выбранного браузера — только на этом Mac, никуда не отправляя. Нужно быть залогиненным в YouTube в этом браузере.
            Chrome-подобные браузеры спросят доступ к «Связке ключей» — нажмите «Разрешить». Для Safari приложению нужен «Полный доступ к диску»
            (Системные настройки → Конфиденциальность и безопасность).
          </p>
        </div>

        <div className="card pad">
          <h3><HardDrive size={15} /> Хранилище</h3>
          <div className="kv">
            <span className="k">Папка приложения</span>
            <span className="v row">{info?.appRoot ?? "…"} {info && <button className="btn sm ghost" onClick={() => revealItemInDir(info.projectsDir)}>Открыть</button>}</span>
            <span className="k">Временные файлы (все)</span>
            <span className="v">{cacheAll == null ? "…" : formatBytes(cacheAll)}</span>
            {project && <><span className="k">Текущий проект</span><span className="v">{cacheProject == null ? "…" : formatBytes(cacheProject)}</span></>}
          </div>
          <div className="row" style={{ marginTop: 12 }}>
            {project && <button className="btn" onClick={() => clear("project")}>Очистить для проекта</button>}
            <button className="btn danger" onClick={() => clear("all")}>Очистить всё</button>
          </div>
        </div>

        <div className="card pad">
          <h3><Wrench size={15} /> Компоненты</h3>
          {!info ? <div className="row muted"><div className="spinner" /> Проверка…</div> : (
            <div className="kv">
              {info.capabilities.tools.map((t) => (
                <FragmentRow key={t.name} k={t.name} ok={!!t.path} v={t.path ? `${t.version ?? ""}` : "не найден"} />
              ))}
              <FragmentRow k="H.264 аппаратно" ok={info.capabilities.h264Hw} v={info.capabilities.h264Hw ? "VideoToolbox" : "нет"} />
              <FragmentRow k="H.265 аппаратно" ok={info.capabilities.hevcHw} v={info.capabilities.hevcHw ? "VideoToolbox" : "нет"} />
              <FragmentRow k="AAC" ok={true} v={info.capabilities.aacAt ? "AudioToolbox (Apple)" : "FFmpeg"} />
              <span className="k">Версия приложения</span><span className="v">{info.version}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function FragmentRow({ k, v, ok }: { k: string; v: string; ok: boolean }) {
  return (
    <>
      <span className="k">{k}</span>
      <span className="v row">{ok ? <CheckCircle2 size={13} color="var(--green)" /> : <XCircle size={13} color="var(--red)" />} <span className="ellipsis">{v}</span></span>
    </>
  );
}
