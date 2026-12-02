// 执行节点里的 PowerShell 脚本没法在这里运行，至少检查括号是否配对（漏写、多写括号会让整个脚本跑不起来）
import fs from 'node:fs';

export function lintPs(src: string): string[] {
  const errors: string[] = [];
  // 去掉 C# 片段（@" … "@）、字符串和注释，只留下代码结构
  let code = src.replace(/@"[\s\S]*?\n"@/g, (m) => m.replace(/[^\n]/g, ' '));
  let outStr = '';
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === "'") {
      let j = i + 1;
      while (j < code.length && !(code[j] === "'" && code[j + 1] !== "'")) j += code[j] === "'" ? 2 : 1;
      outStr += ' '.repeat(j - i + 1).replace(/ /g, (_, k) => (code[i + k] === '\n' ? '\n' : ' '));
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      while (j < code.length && code[j] !== '"') j += code[j] === '`' ? 2 : 1;
      outStr += code.slice(i, j + 1).replace(/[^\n]/g, ' ');
      i = j;
    } else if (c === '#') {
      while (i < code.length && code[i] !== '\n') {
        outStr += ' ';
        i++;
      }
      outStr += '\n';
    } else outStr += c;
  }
  const pairs: Record<string, string> = { ')': '(', '}': '{', ']': '[' };
  const stack: { ch: string; line: number }[] = [];
  outStr.split('\n').forEach((text, li) => {
    for (const ch of text) {
      if ('({['.includes(ch)) stack.push({ ch, line: li + 1 });
      else if (pairs[ch]) {
        const top = stack.pop();
        if (!top || top.ch !== pairs[ch]) errors.push(`第 ${li + 1} 行：多了「${ch}」或括号没配对${top ? `（和第 ${top.line} 行的「${top.ch}」对不上）` : ''}`);
      }
    }
  });
  for (const s of stack) errors.push(`第 ${s.line} 行的「${s.ch}」没有闭合`);
  return errors;
}

export function nodeScripts() {
  const s = fs.readFileSync('agents/desktop-node/node.mjs', 'utf8');
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/const (\w+_SCRIPT) = String\.raw`/g)) {
    const start = m.index! + m[0].length;
    out[m[1]] = s.slice(start, s.indexOf('`;', start));
  }
  return out;
}
