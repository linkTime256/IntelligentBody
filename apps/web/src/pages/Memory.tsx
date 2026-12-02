import { useEffect, useState } from 'react';
import type { MemoryFile } from '../../../../packages/contracts/src/index.ts';
import { api } from '../lib/api.ts';
import { Icon } from '../components/Icon.tsx';

const NAMES: Record<string, string> = { '/profile.md': '关于我', '/preferences.md': '我的偏好' };
const displayName = (p: string) => NAMES[p] ?? p.replace(/^\//, '').replace(/\.md$/, '');
const DESCRIBE: Record<string, string> = { '/profile.md': '你是谁、做什么工作', '/preferences.md': '你希望它怎么做事' };

export function MemoryPage() {
  const [files, setFiles] = useState<MemoryFile[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [newPath, setNewPath] = useState('');
  const [msg, setMsg] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [loaded, setLoaded] = useState(false);

  const load = () =>
    api.memory().then((list) => {
      setFiles(list);
      setLoaded(true);
      return list;
    });
  useEffect(() => {
    load().then((list) => list[0] && pick(list[0]));
    api.memoryEnabled().then((r) => setEnabled(r.enabled));
  }, []);

  const current = files.find((f) => f.path === sel);
  const pick = (f: MemoryFile) => {
    setSel(f.path);
    setDraft(f.content);
    setMsg('');
  };
  const save = async () => {
    if (!sel) return;
    try {
      const f = await api.saveMemory(sel, draft, current?.version ?? 0);
      await load();
      pick(f);
      setMsg('已保存');
    } catch (e: any) {
      setMsg(e.message);
    }
  };
  const create = async (path?: string) => {
    let p = (path ?? newPath).trim();
    if (!p) return;
    if (!p.startsWith('/')) p = '/' + p;
    if (!p.endsWith('.md')) p += '.md';
    try {
      const f = await api.saveMemory(p, '- ', 0);
      setNewPath('');
      await load();
      pick(f);
    } catch (e: any) {
      setMsg(e.message);
    }
  };
  const remove = async () => {
    if (!sel || !confirm(`删除「${displayName(sel)}」？删除后无法恢复。`)) return;
    await api.deleteMemory(sel);
    const list = await load();
    list[0] ? pick(list[0]) : (setSel(null), setDraft(''));
  };
  const toggle = async () => setEnabled((await api.setMemoryEnabled(!enabled)).enabled);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>记忆</h1>
          <p className="lede">它只记你明确让它记住的事，比如"记住：报表都用 Excel，金额保留两位小数"。每个人的记忆只有自己能看到，可以随时修改或删除。</p>
        </div>
        <button className={`switch ${enabled ? 'on' : ''}`} onClick={toggle} aria-pressed={enabled}>
          <span className="switch-knob" aria-hidden="true" />
          {enabled ? '记忆已开启' : '记忆已关闭'}
        </button>
      </header>

      {loaded && files.length === 0 ? (
        <div className="empty-state">
          <Icon name="brain" size={28} />
          <h2>还没有记忆</h2>
          <p>在对话里说"记住：……"，它就会记在这里。也可以先写一份关于你自己的介绍。</p>
          <div className="save-row center">
            <button className="btn-primary" onClick={() => create('/profile.md')}>
              写"关于我"
            </button>
            <button className="btn-quiet" onClick={() => create('/preferences.md')}>
              写"我的偏好"
            </button>
          </div>
        </div>
      ) : (
        <div className="mem">
          <nav className="mem-list" aria-label="记忆文件">
            {files.map((f) => (
              <button key={f.path} className={f.path === sel ? 'on' : ''} onClick={() => pick(f)}>
                <strong>{displayName(f.path)}</strong>
                <small>{DESCRIBE[f.path] ?? `更新于 ${new Date(f.updated_at).toLocaleDateString('zh-CN')}`}</small>
              </button>
            ))}
            <div className="mem-new">
              <input value={newPath} placeholder="新建，例如：应收管理" onChange={(e) => setNewPath(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} aria-label="新建记忆文件" />
              <button className="icon-btn" onClick={() => create()} aria-label="新建" disabled={!newPath.trim()}>
                <Icon name="plus" size={16} />
              </button>
            </div>
          </nav>
          {current && (
            <div className="mem-edit">
              <div className="mem-edit-head">
                <div>
                  <strong>{displayName(current.path)}</strong>
                  <small className="muted">
                    第 {current.version} 版 · {new Date(current.updated_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  </small>
                </div>
                <button className="btn-quiet sm" onClick={remove}>
                  <Icon name="trash" size={14} />
                  删除
                </button>
                <button className="btn-primary sm" onClick={save} disabled={draft === current.content}>
                  保存
                </button>
              </div>
              <label htmlFor="mem-text" className="sr-only">
                记忆内容
              </label>
              <textarea id="mem-text" value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} />
              {msg && <p className="muted small">{msg}</p>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
