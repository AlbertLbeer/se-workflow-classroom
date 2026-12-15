import {compileFunction} from 'node:vm';

// 只压缩前置测试脚本。规格、实测记录、契约、候选文件、评审对象和业务模块始终保留。
export function compactHandoffs(delivered,task,contracts) {
  if (task.test?.level === 'e2e' || task.review || task.role === '评审') return delivered;
  return delivered.map(item => {
    if (contracts.includes(item.id) || task.test?.targets?.includes(item.id)) return item;
    const testIndex = [];
    const artifacts = item.artifacts.filter(({path,content}) => {
      if (content.length < 1200 || !/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(path)) return true;
      const cases = [...content.matchAll(/\b(?:it|test|describe)\s*\(\s*['"`]([^'"`\r\n]{1,180})['"`]/g)]
        .slice(0,24).map(m=>m[1]);
      if (!cases.length || /\b(?:module\.exports|exports\.|export\s)/.test(content)) return true;
      const entry = {path,cases};
      if (JSON.stringify(entry).length >= content.length) return true;
      testIndex.push(entry);
      return false;
    });
    return testIndex.length ? {...item,artifacts,testIndex} : item;
  });
}

// 只解析普通脚本，不加载依赖、不运行代码。ESM、JSX 和 TS 留给项目构建器。
export function checkSyntax(output) {
  for (const {path,content} of output.artifacts) {
    if (!/\.c?js$/i.test(path) || /^\s*(?:import|export)\b/m.test(content)) continue;
    try {
      compileFunction(content.replace(/^#![^\n]*/, ''), ['exports','require','module','__filename','__dirname'], {filename:path});
    } catch (error) {
      if (/import|export|await|Unexpected token '<'/.test(error.message)) continue;
      throw new Error(path + ' 本地语法检查失败，' + error.message.slice(0,180));
    }
  }
}

// 增量替换只允许修改已有文件中的唯一原文。合并后仍走完整校验和独立检验。
export function expandEdits(value,prior) {
  if (value?.edits === undefined) return value;
  if (!prior || !Array.isArray(value.edits) || !value.edits.length || value.edits.length > 24 ||
      value.artifacts !== undefined) throw new Error('局部修订须基于已有文件，只提交 1 至 24 处 edits。');
  const files = new Map(prior.artifacts.map(f=>[f.path,f.content]));
  const changed = new Set();
  for (const edit of value.edits) {
    const {path,find,replace} = edit ?? {};
    const text = files.get(path);
    if (text === undefined || typeof find !== 'string' || !find.trim() || typeof replace !== 'string' ||
        find === replace || text.indexOf(find) < 0 || text.indexOf(find) !== text.lastIndexOf(find)) {
      throw new Error('edits 必须逐项匹配原路径和唯一原文，有歧义时请改发完整的变动文件。');
    }
    const result = text.replace(find,()=>replace);
    if (result.length > 48000) throw new Error('局部修订内容过长。');
    files.set(path,result);
    changed.add(path);
  }
  return {...value,artifacts:[...changed].map(path=>({path,content:files.get(path)}))};
}
