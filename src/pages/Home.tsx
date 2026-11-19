import { useEffect, useState } from "react";
import { Plus, Film, Trash2, FolderOpen } from "lucide-react";
import { api, errorText, fileUrl } from "../lib/api";
import { useProject } from "../store/project";
import { useUi, toast } from "../store/ui";
import { Modal } from "../components/ui";
import type { ProjectSummary } from "../lib/types";
import { ensureMediaReady } from "../lib/importer";

function ago(ts: number) {
  const d = (Date.now() - ts) / 1000;
  if (d < 60) return "только что";
  if (d < 3600) return `${Math.floor(d / 60)} мин назад`;
  if (d < 86400) return `${Math.floor(d / 3600)} ч назад`;
  return new Date(ts).toLocaleDateString("ru-RU", { day: "numeric", month: "short", year: "numeric" });
}

export function HomePage() {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [toDelete, setToDelete] = useState<ProjectSummary | null>(null);
  const current = useProject((s) => s.project);

  const reload = () => api.projectList().then(setProjects).catch((e) => toast(errorText(e), "error"));
  useEffect(() => { void reload(); }, [current?.id]);

  const create = async () => {
    try {
      await useProject.getState().create(name);
      setCreating(false);
      setName("");
      useUi.getState().setSettings({ lastProjectId: useProject.getState().project?.id ?? null });
      useUi.getState().go("import");
    } catch (e) {
      toast(`Не удалось создать проект: ${errorText(e)}`, "error");
    }
  };

  const open = async (id: string) => {
    if (await useProject.getState().open(id)) {
      useUi.getState().setSettings({ lastProjectId: id });
      const p = useProject.getState().project!;
      void ensureMediaReady();
      useUi.getState().go(p.media.length === 0 ? "import" : "clips");
    }
  };

  const remove = async (p: ProjectSummary) => {
    try {
      if (current?.id === p.id) await useProject.getState().close();
      await api.projectTrash(p.id);
      toast(`Проект «${p.name}» перемещён в Корзину`, "success");
      setToDelete(null);
      void reload();
    } catch (e) {
      toast(errorText(e), "error");
    }
  };

  return (
    <div className="page">
      <div className="hero">
        <div className="hero-card">
          <h2>Длинное видео → короткие вертикальные ролики</h2>
          <p className="muted" style={{ marginTop: 0 }}>Для TikTok, Reels и Shorts. Всё обрабатывается на вашем Mac.</p>
          <div className="row" style={{ marginTop: 18 }}>
            <button className="btn primary lg" onClick={() => setCreating(true)}><Plus size={17} /> Новый проект</button>
            {current && <button className="btn lg" onClick={() => useUi.getState().go("clips")}>Продолжить «{current.name}»</button>}
          </div>
        </div>
        <div className="card pad">
          <div className="section-title">Как это работает</div>
          <div className="steps">
            <div className="step"><span className="n">1</span> Добавьте видео файлом или ссылкой YouTube</div>
            <div className="step"><span className="n">2</span> Отметьте моменты на таймлайне или вставьте список таймингов</div>
            <div className="step"><span className="n">3</span> Настройте вертикальный кадр 9:16 в редакторе</div>
            <div className="step"><span className="n">4</span> Экспортируйте ролики с пресетом нужной площадки</div>
          </div>
        </div>
      </div>

      <div className="page-head"><div><h1 style={{ fontSize: 17 }}>Последние проекты</h1></div></div>
      {projects === null ? (
        <div className="row muted"><div className="spinner" /> Загрузка…</div>
      ) : projects.length === 0 ? (
        <div className="card empty">
          <FolderOpen size={30} />
          <h3>Проектов пока нет</h3>
          <div>Создайте первый проект — он сохранится автоматически.</div>
        </div>
      ) : (
        <div className="projects-grid">
          {projects.map((p) => (
            <div key={p.id} className="project-card" onDoubleClick={() => open(p.id)} onClick={() => open(p.id)}>
              <div className="thumb" style={p.thumbnail ? { backgroundImage: `url("${fileUrl(p.thumbnail)}")` } : undefined}>
                {!p.thumbnail && <Film size={26} />}
              </div>
              <div className="meta">
                <div className="name ellipsis">{p.name}{current?.id === p.id && <span className="badge accent" style={{ marginLeft: 6 }}>открыт</span>}</div>
                <div className="faint small">{ago(p.updatedAt)} · видео: {p.mediaCount} · клипов: {p.clipCount}</div>
              </div>
              <button className="btn icon sm more danger" title="В Корзину" onClick={(e) => { e.stopPropagation(); setToDelete(p); }}><Trash2 size={13} /></button>
            </div>
          ))}
        </div>
      )}

      {creating && (
        <Modal onClose={() => setCreating(false)}>
          <h2>Новый проект</h2>
          <p className="muted">Например, название подкаста или выпуска.</p>
          <input className="input" style={{ width: "100%" }} autoFocus placeholder="Название проекта" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} />
          <div className="actions">
            <button className="btn" onClick={() => setCreating(false)}>Отмена</button>
            <button className="btn primary" onClick={create}>Создать</button>
          </div>
        </Modal>
      )}
      {toDelete && (
        <Modal onClose={() => setToDelete(null)}>
          <h2>Переместить проект в Корзину?</h2>
          <p className="muted">«{toDelete.name}» — папка проекта (настройки, клипы, скачанные с YouTube видео и кеш) окажется в Корзине macOS, её можно будет восстановить. Ваши исходные видеофайлы и готовые ролики не затрагиваются.</p>
          <div className="actions">
            <button className="btn" onClick={() => setToDelete(null)}>Отмена</button>
            <button className="btn primary" onClick={() => remove(toDelete)}>В Корзину</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
