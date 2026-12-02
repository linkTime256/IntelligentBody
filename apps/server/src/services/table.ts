// 读取表格文件（Excel .xlsx、CSV/TSV、JSON），只用 Node 自带模块。
// 用途：把用户桌面上的数据表读出来，预览给用户挑选，再录入业务系统或桌面软件。
import zlib from 'node:zlib';

export type Table = { sheet: string; sheets: string[]; columns: string[]; rows: string[][] };

export class TableError extends Error {}

// ---------- 文本解码：Excel 在中文 Windows 上另存的 CSV 通常是 GBK ----------
export function decodeText(buf: Buffer): string {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  if (!utf8.includes('�')) return utf8;
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return utf8;
  }
}

// ---------- CSV ----------
export function parseCsv(text: string): string[][] {
  const first = text.split('\n', 1)[0];
  const delim = (first.match(/\t/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? '\t' : (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') {
        if (text[i + 1] === '"') (cell += '"'), i++;
        else q = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') q = true;
    else if (ch === delim) row.push(cell), (cell = '');
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell), rows.push(row), (row = []), (cell = '');
    } else cell += ch;
  }
  if (cell !== '' || row.length) row.push(cell), rows.push(row);
  return rows;
}

// ---------- ZIP（xlsx 本质是 zip） ----------
function unzip(buf: Buffer): Map<string, () => Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--)
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw new TableError('文件不是有效的 Excel（xlsx）文件');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, () => Buffer>();
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    out.set(name, () => {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + csize);
      return method === 8 ? zlib.inflateRawSync(data) : data;
    });
    p += 46 + nlen + elen + clen;
  }
  return out;
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENT[e] ?? m),
  );
const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unxml(m[1])).join('');

function colIndex(ref: string) {
  let n = 0;
  for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// Excel 日期是从 1899-12-30 起的天数
function excelDate(v: number) {
  const ms = Math.round((v - 25569) * 86400_000);
  const d = new Date(ms);
  const pad = (x: number) => String(x).padStart(2, '0');
  const day = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hasTime = Math.abs(v % 1) > 1e-9;
  return hasTime ? `${day} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}${d.getUTCSeconds() ? ':' + pad(d.getUTCSeconds()) : ''}` : day;
}

function dateStyles(stylesXml: string | undefined): Set<number> {
  const out = new Set<number>();
  if (!stylesXml) return out;
  const custom = new Map<number, string>();
  for (const m of stylesXml.matchAll(/<numFmt\s[^>]*>/g)) custom.set(Number(attr(m[0], 'numFmtId')), unxml(attr(m[0], 'formatCode') ?? ''));
  const isDate = (id: number) => {
    if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47) || (id >= 27 && id <= 36) || (id >= 50 && id <= 58)) return true;
    const code = custom.get(id);
    return !!code && /[ymdhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''));
  };
  const xfs = stylesXml.match(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/)?.[1] ?? '';
  [...xfs.matchAll(/<xf\s[^>]*?\/?>/g)].forEach((m, i) => isDate(Number(attr(m[0], 'numFmtId') ?? 0)) && out.add(i));
  return out;
}

function fmtNumber(v: string) {
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  // 去掉浮点误差：0.1+0.2 这类
  return String(Number(n.toPrecision(15)));
}

export function readXlsx(buf: Buffer, sheetName?: string): Table {
  const zip = unzip(buf);
  const get = (n: string) => zip.get(n)?.().toString('utf8');
  const wb = get('xl/workbook.xml');
  if (!wb) throw new TableError('文件不是有效的 Excel（xlsx）文件');
  const rels = new Map<string, string>();
  for (const m of (get('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\s[^>]*>/g)) rels.set(attr(m[0], 'Id')!, attr(m[0], 'Target')!);
  const sheets = [...wb.matchAll(/<sheet\s[^>]*>/g)].map((m) => ({ name: unxml(attr(m[0], 'name') ?? ''), rid: attr(m[0], 'r:id') ?? '' }));
  if (!sheets.length) throw new TableError('Excel 里没有工作表');
  const chosen = sheetName ? sheets.find((s) => s.name === sheetName) ?? sheets.find((s) => s.name.includes(sheetName)) : sheets[0];
  if (!chosen) throw new TableError(`没有名为「${sheetName}」的工作表，可选：${sheets.map((s) => s.name).join('、')}`);
  let target = rels.get(chosen.rid) ?? 'worksheets/sheet1.xml';
  target = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
  const xml = get(target);
  if (!xml) throw new TableError(`读取工作表「${chosen.name}」失败`);
  const shared = [...(get('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1].replace(/<rPh[\s\S]*?<\/rPh>/g, '')));
  const dates = dateStyles(get('xl/styles.xml'));
  const grid: string[][] = [];
  for (const rm of xml.matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const r = Number(attr(rm[1], 'r') ?? grid.length + 1) - 1;
    const row: string[] = [];
    let next = 0;
    for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = attr(cm[1], 'r');
      const ci = ref ? colIndex(ref) : next;
      next = ci + 1;
      const t = attr(cm[1], 't');
      const s = Number(attr(cm[1], 's') ?? -1);
      const body = cm[2] ?? '';
      const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
      let val = '';
      if (t === 's') val = shared[Number(v)] ?? '';
      else if (t === 'inlineStr') val = texts(body);
      else if (t === 'b') val = v === '1' ? 'TRUE' : 'FALSE';
      else if (t === 'str' || t === 'e') val = unxml(v ?? '');
      else if (v !== undefined) val = dates.has(s) ? excelDate(Number(v)) : fmtNumber(v);
      row[ci] = val;
    }
    grid[r] = Array.from(row, (x) => x ?? '');
  }
  return toTable(Array.from(grid, (x) => x ?? []), chosen.name, sheets.map((s) => s.name));
}

// 第一行非空的当表头；去掉全空的行和列
function toTable(grid: string[][], sheet: string, sheets: string[]): Table {
  const rows = grid.map((r) => r.map((c) => String(c ?? '').trim())).filter((r) => r.some((c) => c));
  if (!rows.length) return { sheet, sheets, columns: [], rows: [] };
  const width = Math.max(...rows.map((r) => r.length));
  const used = Array.from({ length: width }, (_, i) => rows.some((r) => r[i]));
  const keep = (r: string[]) => Array.from({ length: width }, (_, i) => r[i] ?? '').filter((_, i) => used[i]);
  const [head, ...body] = rows.map(keep);
  const seen = new Map<string, number>();
  const columns = head.map((h, i) => {
    let name = h || `第${i + 1}列`;
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    if (n) name = `${name}_${n + 1}`;
    return name;
  });
  return { sheet, sheets, columns, rows: body };
}

export function readTable(buf: Buffer, fileName: string, sheet?: string): Table {
  const ext = (fileName.split('.').pop() ?? '').toLowerCase();
  if (ext === 'xlsx' || ext === 'xlsm') return readXlsx(buf, sheet);
  if (ext === 'xls' || ext === 'et')
    throw new TableError(
      '这是老版 Excel（.xls）格式，需要先转成 .xlsx。可以用 run_command 执行：python3 -c "import pandas as pd; pd.read_excel(\'文件.xls\').to_excel(\'文件.xlsx\', index=False)"；如果云端电脑没有对应的库，就在执行节点上用 desktop_command 让 Excel/WPS 另存为 xlsx。',
    );
  if (ext === 'json') {
    let data: any = JSON.parse(decodeText(buf));
    if (!Array.isArray(data)) data = data.rows ?? data.data ?? data.items ?? data.list ?? Object.values(data).find(Array.isArray) ?? [];
    if (!Array.isArray(data)) throw new TableError('JSON 里没有找到数组');
    const columns = [...new Set(data.flatMap((r: any) => (r && typeof r === 'object' && !Array.isArray(r) ? Object.keys(r) : [])))] as string[];
    if (!columns.length) return toTable(data.map((r: any) => (Array.isArray(r) ? r.map(String) : [String(r)])), 'JSON', ['JSON']);
    const cell = (v: any) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
    return { sheet: 'JSON', sheets: ['JSON'], columns, rows: data.map((r: any) => columns.map((c) => cell(r?.[c]))) };
  }
  if (['csv', 'tsv', 'txt'].includes(ext)) return toTable(parseCsv(decodeText(buf)), ext.toUpperCase(), [ext.toUpperCase()]);
  // 没有扩展名时按内容猜
  if (buf[0] === 0x50 && buf[1] === 0x4b) return readXlsx(buf, sheet);
  throw new TableError(`不支持的表格格式 .${ext}，支持 xlsx、csv、tsv、json`);
}

export function toCsv(columns: string[], rows: string[][]) {
  const esc = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return '﻿' + [columns, ...rows].map((r) => r.map((c) => esc(String(c ?? ''))).join(',')).join('\r\n') + '\r\n';
}

export function toRecords(columns: string[], rows: string[][]) {
  return rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i] ?? ''])));
}

// 给模型看的预览：用制表符分隔，带行号（行号从 1 开始，对应数据行，不含表头）
export function preview(t: Table, limit = 30) {
  const head = `工作表：${t.sheet}${t.sheets.length > 1 ? `（全部：${t.sheets.join('、')}）` : ''}\n共 ${t.rows.length} 行数据，${t.columns.length} 列\n`;
  const lines = [['行号', ...t.columns].join('\t'), ...t.rows.slice(0, limit).map((r, i) => [i + 1, ...t.columns.map((_, k) => (r[k] ?? '').replace(/\s+/g, ' ').slice(0, 60))].join('\t'))];
  return head + lines.join('\n') + (t.rows.length > limit ? `\n…（还有 ${t.rows.length - limit} 行）` : '');
}
