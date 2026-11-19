import { useEffect, useState } from "react";
import { open as openDialog, confirm } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Gauge, HardDrive, Wrench, FolderOpen, RotateCcw, CheckCircle2, XCircle, MonitorPlay, Brain, Download, Trash2, Cloud, KeyRound } from "lucide-react";
import { aiConfig } from "../lib/ai";
import { useModels, whisperModelId, llmModelId } from "../lib/ai";
import { useJobs } from "../store/jobs";
import { ProgressBar } from "../components/ui";
import { JobControls } from "../components/JobsPanel";
import { api, errorText } from "../lib/api";
import { useUi, toast } from "../store/ui";
import { useProject } from "../store/project";
import { ensureMediaReady } from "../lib/importer";
import { formatBytes } from "../lib/time";
import { Seg } from "../components/ui";
import type { PerformanceMode } from "../lib/types";

const MODES: Record<PerformanceMode, string> = {
  fast: "Минимальная нагрузка: лёгкие AI-модели (Whisper Small, Qwen3.5 2B), копии для просмотра в 720p.",
  balanced: "Точные модели (Whisper Turbo, Qwen3.5 4B), копии для просмотра в 1080p. Рекомендуется для MacBook Air.",
  quality: "Точные модели и копии для просмотра до 1440p — чётче превью, больше места на диске.",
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

        <ModelsCard />
        <CloudCard />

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
          {settings.ytCookiesBrowser === "safari" && (
            <button className="btn sm" style={{ marginTop: 8 }} onClick={() => api.openPrivacySettings()}>Открыть «Полный доступ к диску»</button>
          )}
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

function ModelsCard() {
  const list = useModels((s) => s.list);
  const jobs = useJobs((s) => s.jobs);
  const settings = useUi((s) => s.settings);
  useEffect(() => { void useModels.getState().refresh(); }, []);
  const activeW = list ? whisperModelId() : null;
  const activeL = list ? llmModelId() : null;
  void settings;
  const download = (id: string) => api.jobModelDownload(id).catch((e) => toast(errorText(e), "error"));
  const remove = async (id: string, name: string) => {
    if (!(await confirm(`Удалить модель «${name}» с диска? Её можно будет загрузить снова.`, { title: "Удалить модель?", kind: "warning", okLabel: "Удалить", cancelLabel: "Отмена" }))) return;
    await api.modelDelete(id).catch((e) => toast(errorText(e), "error"));
    void useModels.getState().refresh();
  };
  return (
    <div className="card pad">
      <h3><Brain size={15} /> AI-модели</h3>
      <p className="faint small" style={{ marginTop: -6 }}>Модели работают локально на вашем Mac, видео никуда не отправляется. Модель выбирается по режиму производительности.</p>
      {!list ? <div className="row muted"><div className="spinner" /> Проверка…</div> : list.map((m) => {
        const job = Object.values(jobs).filter((j) => j.kind === "model" && j.refId === m.id).sort((a, b) => b.createdAt - a.createdAt)[0];
        const busy = job && ["queued", "running", "paused"].includes(job.status);
        const inUse = m.id === activeW || m.id === activeL || m.kind === "vad";
        return (
          <div key={m.id} className="model-row">
            <div style={{ minWidth: 0 }}>
              <div className="row wrap">
                <b>{m.name}</b>
                <span className="faint small">{m.size > 5e8 ? `${(m.size / 1e9).toFixed(1)} ГБ` : `${Math.max(1, Math.round(m.size / 1e6))} МБ`} · ОЗУ ~{m.ramMb >= 1000 ? `${(m.ramMb / 1000).toFixed(1)} ГБ` : `${m.ramMb} МБ`} · {m.license}</span>
                {m.installed && <span className="badge green">Загружена</span>}
                {m.installed && inUse && m.kind !== "vad" && <span className="badge accent">Используется</span>}
              </div>
              <div className="faint small">{m.description}</div>
              {busy && job && (
                <div className="col" style={{ gap: 4, marginTop: 6 }}>
                  <div className="row small faint"><span className="grow">{job.status === "paused" ? "Пауза" : job.message}</span><JobControls job={job} /></div>
                  <ProgressBar value={job.progress} />
                </div>
              )}
              {!busy && job?.status === "failed" && <div className="small" style={{ color: "var(--red)" }}>{errorText(job.error ?? "")}</div>}
            </div>
            <div className="row">
              {!m.installed && !busy && <button className="btn sm" onClick={() => download(m.id)}><Download size={12} /> {m.partial > 0 ? "Продолжить" : "Загрузить"}</button>}
              {m.installed && <button className="btn icon sm ghost danger" title="Удалить с диска" onClick={() => remove(m.id, m.name)}><Trash2 size={13} /></button>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function CloudCard() {
  const settings = useUi((s) => s.settings);
  const setSettings = useUi((s) => s.setSettings);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  const [testing, setTesting] = useState(false);
  useEffect(() => { void api.secretExists().then(setHasKey).catch(() => setHasKey(false)); }, []);
  const cloud = settings.aiProvider === "openai";
  const saveKey = async () => {
    try {
      await api.secretSet(key);
      setKey("");
      setHasKey(true);
      toast("Ключ сохранён в Связке ключей macOS", "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  };
  const test = async () => {
    setTesting(true);
    try {
      const r = await api.aiTest(aiConfig());
      toast(`Облачный AI отвечает: «${r}»`, "success");
    } catch (e) {
      toast(`Проверка не прошла: ${errorText(e)}`, "error");
    } finally {
      setTesting(false);
    }
  };
  return (
    <div className="card pad">
      <h3><Cloud size={15} /> Облачный AI (необязательно)</h3>
      <p className="faint small" style={{ marginTop: -6 }}>
        По умолчанию весь анализ выполняется на вашем Mac бесплатно. Облачный сервис можно подключить для анализа смысла
        (хайлайты, заголовки): в него будет отправляться <b>только текст транскрипта</b>, не видео. Использование облачных API обычно платное — по тарифам выбранного сервиса.
      </p>
      <Seg value={settings.aiProvider} onChange={(v) => setSettings({ aiProvider: v })}
        options={[{ value: "local", label: "Локально на Mac" }, { value: "openai", label: "Облачный API" }]} />
      {cloud && (
        <div className="col" style={{ marginTop: 12 }}>
          <label className="field">Адрес API (OpenAI-совместимый)
            <input className="input mono" value={settings.cloudBaseUrl} onChange={(e) => setSettings({ cloudBaseUrl: e.target.value.trim() })} placeholder="https://api.openai.com/v1" />
          </label>
          <label className="field">Модель
            <input className="input mono" value={settings.cloudModel} onChange={(e) => setSettings({ cloudModel: e.target.value.trim() })} placeholder="например, gpt-4.1-mini или openai/gpt-4o-mini (OpenRouter)" />
          </label>
          <label className="field">API-ключ {hasKey && <span className="badge green">сохранён в Связке ключей</span>}
            <div className="row">
              <input className="input grow mono" type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={hasKey ? "•••••••• (введите новый, чтобы заменить)" : "sk-…"} />
              <button className="btn" disabled={!key.trim()} onClick={saveKey}><KeyRound size={13} /> Сохранить</button>
              {hasKey && <button className="btn icon ghost danger" title="Удалить ключ" onClick={async () => { await api.secretDelete(); setHasKey(false); }}><Trash2 size={13} /></button>}
            </div>
          </label>
          <div className="row">
            <button className="btn" disabled={testing || !hasKey || !settings.cloudModel} onClick={test}>{testing ? <div className="spinner" /> : null} Проверить подключение</button>
            <span className="faint small">Подходит OpenAI, OpenRouter, Groq, Together, LM Studio и другие сервисы с OpenAI-совместимым API.</span>
          </div>
        </div>
      )}
    </div>
  );
}
