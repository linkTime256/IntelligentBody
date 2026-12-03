import { useEffect, useState } from 'react';
import { api, type KnowledgeDocView } from '../lib/api.ts';
import { useMe } from '../lib/me.ts';
import { Icon } from '../components/Icon.tsx';

export function KnowledgePage() {
  const admin = useMe().user.role === 'admin';
  const [docs, setDocs] = useState<KnowledgeDocView[]>([]);
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState('制度规范');
  const [access, setAccess] = useState<'all' | 'admin'>('all');
  const [content, setContent] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => api.knowledge().then(setDocs);
  useEffect(() => {
    load();
  }, []);

  const pickFile = async (file?: File) => {
    if (!file) return;
    const text = await file.text();
    if (!title.trim()) setTitle(file.name.replace(/\.[^.]+$/, ''));
    setContent(text);
    setErrs((o) => ({ ...o, title: '', content: '' }));
  };

  const save = async () => {
    const next: Record<string, string> = {};
    if (!title.trim()) next.title = '文档标题不能为空';
    if (!content.trim()) next.content = '文档内容不能为空';
    if (Object.keys(next).length) return setErrs(next);
    setErrs({});
    setErr('');
    setBusy(true);
    try {
      await api.addKnowledge({ title, category, access, content });
      setAdding(false);
      setTitle('');
      setContent('');
      load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>知识库</h1>
          <p className="lede">上传公司制度、操作手册、报销标准或产品目录。AI 回答问题和执行任务时会自动检索你权限范围内的文档。</p>
        </div>
        {admin && !adding && (
          <button className="btn-primary" onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} />
            添加文档
          </button>
        )}
      </header>

      {adding && (
        <div className="ifm">
          <div className="ifm-head">
            <strong>添加知识文档</strong>
            <button className="icon-btn" onClick={() => setAdding(false)} aria-label="关闭">
              <Icon name="x" size={16} />
            </button>
          </div>
          <div className="form">
            <label>
              <span>
                标题<span className="req" aria-hidden="true">*</span>
              </span>
              <input className={errs.title ? 'invalid' : ''} value={title} onChange={(e) => (setTitle(e.target.value), setErrs((o) => ({ ...o, title: '' })))} placeholder="例如：2026 差旅报销制度" required />
              {errs.title && <small className="field-err">{errs.title}</small>}
            </label>
            <label>
              分类
              <input value={category} onChange={(e) => setCategory(e.target.value)} placeholder="制度规范 / 操作手册 / 产品目录" />
            </label>
            <label>
              谁可以检索
              <select value={access} onChange={(e) => setAccess(e.target.value as 'all' | 'admin')}>
                <option value="all">所有成员</option>
                <option value="admin">仅管理员</option>
              </select>
            </label>
            <label>
              <span>
                文档内容（支持直接选 .md / .txt / .csv 文件导入）<span className="req" aria-hidden="true">*</span>
              </span>
              <input type="file" accept=".md,.txt,.csv,.json" onChange={(e) => pickFile(e.target.files?.[0])} />
              <textarea className={errs.content ? 'invalid' : ''} rows={8} value={content} onChange={(e) => (setContent(e.target.value), setErrs((o) => ({ ...o, content: '' })))} placeholder="粘贴文档正文，系统会自动按段落切片索引…" required />
              {errs.content && <small className="field-err">{errs.content}</small>}
            </label>
          </div>
          {err && <p className="err">{err}</p>}
          <div className="save-row">
            <button className="btn-primary" onClick={save} disabled={busy}>
              {busy ? '正在切片入库…' : '保存入库'}
            </button>
            <button className="btn-quiet" onClick={() => setAdding(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      {docs.length === 0 ? (
        <p className="muted empty-line">知识库还是空的。{admin ? '点右上角「添加文档」导入制度或手册。' : '等待管理员上传文档。'}</p>
      ) : (
        <ul className="irows">
          {docs.map((d) => (
            <li key={d.id} className="irow">
              <div className="irow-main">
                <div className="irow-title">
                  <strong>{d.title}</strong>
                  <span className="tag">{d.category}</span>
                  <span className="tag">{d.chunk_count} 个片段</span>
                  {d.access === 'admin' && <span className="tag">仅管理员</span>}
                </div>
                <small className="muted">更新于 {new Date(d.updated_at).toLocaleString('zh-CN', { hour12: false })}</small>
              </div>
              {admin && (
                <div className="irow-actions">
                  <button className="link" onClick={async () => confirm(`删除文档「${d.title}」？`) && (await api.deleteKnowledge(d.id), load())}>
                    删除
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
