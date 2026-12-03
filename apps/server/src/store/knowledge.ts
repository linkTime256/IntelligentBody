// 组织知识库：制度、操作手册、产品目录切片存储 + 中英文混合检索 + 文档级权限过滤
import { db, newId, now, tx } from './db.ts';
import { canUseResource, normalizeAccess, type ResourceAccess } from './permissions.ts';

export type KnowledgeDoc = {
  id: string;
  title: string;
  category: string;
  access: ResourceAccess;
  chunk_count: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

// 中英文混合分词：英文/数字按词，中文按连续 2-gram + 单字（兼顾专有名词和短查询）
export function tokenize(text: string): string[] {
  const s = String(text ?? '').toLowerCase();
  const terms: string[] = [];
  for (const m of s.matchAll(/[a-z0-9_.-]{2,}/g)) terms.push(m[0]);
  for (const m of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) {
      terms.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) terms.push(run.slice(i, i + 2));
    }
  }
  return terms;
}

// 按段落切片，每片约 450 字、带 60 字上下文重叠
export function splitChunks(content: string, maxLen = 480, overlap = 60): string[] {
  const clean = String(content ?? '').replace(/\r\n/g, '\n').trim();
  if (!clean) return [];
  const paras = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let cur = '';
  const push = (text: string) => {
    let t = text.trim();
    while (t.length > maxLen) {
      chunks.push(t.slice(0, maxLen));
      t = t.slice(maxLen - overlap);
    }
    if (t) chunks.push(t);
  };
  for (const p of paras) {
    if (!cur) cur = p;
    else if (cur.length + p.length + 2 <= maxLen) cur += '\n\n' + p;
    else {
      push(cur);
      cur = cur.slice(-overlap) + '\n' + p;
    }
  }
  if (cur) push(cur);
  return chunks;
}

function toDoc(r: any): KnowledgeDoc {
  let acc: ResourceAccess = 'all';
  try {
    acc = normalizeAccess(r.access ? JSON.parse(r.access) : 'all');
  } catch {}
  return { ...r, access: acc };
}

export function listKnowledgeDocs(userId?: string): KnowledgeDoc[] {
  const all = (db.prepare('SELECT * FROM knowledge_docs ORDER BY updated_at DESC').all() as any[]).map(toDoc);
  return userId ? all.filter((d) => canUseResource(userId, d.access)) : all;
}

export function saveKnowledgeDoc(input: { title: string; content: string; category?: string; access?: ResourceAccess; created_by?: string }): KnowledgeDoc {
  const title = input.title.trim();
  if (!title) throw new Error('文档标题不能为空');
  const chunks = splitChunks(input.content);
  if (!chunks.length) throw new Error('文档内容不能为空');
  const id = newId('doc');
  const t = now();
  const acc = normalizeAccess(input.access);
  tx(() => {
    db.prepare('INSERT INTO knowledge_docs (id, title, category, access, chunk_count, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      id,
      title.slice(0, 120),
      (input.category || '通用').trim().slice(0, 40),
      JSON.stringify(acc),
      chunks.length,
      input.created_by ?? null,
      t,
      t,
    );
    const ins = db.prepare('INSERT INTO knowledge_chunks (doc_id, idx, content, terms) VALUES (?, ?, ?, ?)');
    chunks.forEach((c, idx) => {
      const uniq = [...new Set(tokenize(title + ' ' + c))];
      ins.run(id, idx, c, JSON.stringify(uniq));
    });
  });
  return listKnowledgeDocs().find((d) => d.id === id)!;
}

export function deleteKnowledgeDoc(id: string) {
  db.prepare('DELETE FROM knowledge_docs WHERE id = ?').run(id);
}

export type KnowledgeHit = { doc_id: string; title: string; category: string; score: number; content: string };

// 先按用户权限过滤文档，再按词项命中率 + 标题加权排序返回 Top-K 片段
export function searchKnowledge(userId: string | undefined, query: string, topK = 5): KnowledgeHit[] {
  const qTerms = [...new Set(tokenize(query))];
  if (!qTerms.length) return [];
  const docs = listKnowledgeDocs(userId);
  if (!docs.length) return [];
  const docMap = new Map(docs.map((d) => [d.id, d]));
  const placeholders = docs.map(() => '?').join(',');
  const rows = db.prepare(`SELECT doc_id, content, terms FROM knowledge_chunks WHERE doc_id IN (${placeholders})`).all(...docs.map((d) => d.id)) as {
    doc_id: string;
    content: string;
    terms: string;
  }[];

  const scored: KnowledgeHit[] = [];
  for (const r of rows) {
    const doc = docMap.get(r.doc_id);
    if (!doc) continue;
    const termSet = new Set<string>(JSON.parse(r.terms));
    let hit = 0;
    for (const qt of qTerms) if (termSet.has(qt)) hit++;
    if (hit === 0) continue;
    const titleBoost = doc.title.toLowerCase().includes(query.trim().toLowerCase()) ? 0.5 : 0;
    const score = hit / qTerms.length + titleBoost;
    scored.push({ doc_id: doc.id, title: doc.title, category: doc.category, score: Number(score.toFixed(3)), content: r.content });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.min(Math.max(topK, 1), 10));
}
