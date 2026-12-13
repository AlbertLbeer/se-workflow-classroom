// 自包含的课堂摘要。证据链接相对本轮目录，离线解压即可查看。
const fmt = n => n.toLocaleString('zh-CN');
const states = {assigned: '已派发', failed: '复验未通过', closed: '已核销'};
const titles = ['两项缺陷同时出现', '仅恢复名额判断', '再移除窄屏遮挡'];
const badge = status => `<span class="${status}">${states[status]}</span>`;

export function briefing({runId, dev}, {stages}) {
  const {single, layered} = dev;
  const saving = ((1 - layered.allHandoffBytes / single.allHandoffBytes) * 100).toFixed(1);
  const cards = stages.map((s, i) => `
    <article>
      <div class="top"><small>0${i+1}　${titles[i]}</small><b>${s.passed}/${s.total}</b></div>
      <div class="meter" aria-hidden="true">${Array.from({length:s.total}, (_, j) => '<i class="'+(j < s.passed ? 'ok' : '')+'"></i>').join('')}</div>
      <div>名额 · D1-T1 ${badge(s.status['DEF-01'])}</div>
      <p>最后 1 席有 <strong>${s.reserved} 人</strong>成功，满员后${s.full === 'full' ? '拒绝报名' : '仍可报名'}。</p>
      <div>窄屏 · D2-T3 ${badge(s.status['DEF-02'])}</div>
      <p>390 × 844 点击报名，发出 <strong>${s.posts} 次</strong>请求。</p>
      <footer>${s.changed ? '仅变更 '+s.changed.split('/').at(-1) : '同时注入两个故障补丁'}<br>
      <a href="${s.mode}/screenshots/tc-viewport-student-390x844${s.posts ? '' : '-annotated'}.png">查看窄屏截图 ↗</a></footer>
    </article>`).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>校园报名 · 逐条核销实测</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f2f5f8;color:#162f46;font:16px/1.65 "Microsoft YaHei",sans-serif}
main{max-width:1180px;margin:auto;padding:4vh 24px}header,.top,article>div,nav{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
header{font-size:14px;color:#455f75}h1{line-height:1.25;font-size:clamp(26px,3.4vw,42px);letter-spacing:-.03em;margin:20px 0 8px}
section{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin:22px 0}
article,aside{background:white;border-radius:16px;padding:22px;border:1px solid #dbe4ed}article:nth-child(2){border:2px solid #24736a;padding:21px}
small{font-size:17px;font-weight:bold}b{font-size:29px;font-variant-numeric:tabular-nums}p,footer{font-size:14px;color:#445c70;margin:6px 0 20px}
footer{border-top:1px solid #dae3ea;padding-top:12px;margin:0}a{color:#07578f;text-underline-offset:4px}
span{border-radius:5px;padding:2px 9px;font-size:14px;background:#edf1fa;color:#254983}.closed{background:#d7f5ec;color:#075748}.failed{background:#ffead7;color:#983707}
.meter{margin:10px 0 22px;gap:5px}.meter i{flex:1;height:7px;background:#e6a36c;border-radius:3px}.meter .ok{background:#158272}
aside{background:#143446;color:#fff}aside p{color:#d4e3ec;margin:6px 0 0}nav{margin-top:18px;justify-content:flex-start;gap:16px;font-size:14px}
@media(max-width:940px){section{grid-template-columns:1fr}main{padding:20px 16px}}
</style>
<main><header>第十三组　/　任务编排器　/　06 总验收 <code>${runId}</code></header>
<h1>名额修好了，手机上就能报名吗？</h1>
每个版本都跑同一套 6 项检查。3 个失败用例指向 2 个责任任务，分别复验、分别关闭。
<section>${cards}</section>
<aside><strong>同一份交付，交接文件正文减少 ${saving}%</strong>
<p>单 DEV　${single.allHandoffFiles} 次 · ${fmt(single.allHandoffBytes)} 字节　→　分层 DEV　${layered.allHandoffFiles} 次 · ${fmt(layered.allHandoffBytes)} 字节。两种模式均通过 ${single.assertions} 条自检，最终 ${single.moduleFiles} 个文件逐一核对一致。</p>
<p>统计两轮任务交接，重复文件重复计数。测试使用预置实现与隔离副本，未测模型费用或并行速度。</p></aside>
<nav><a href="report.html">独立验收详情</a><a href="measured-review.json">逐条核销台账</a><a href="layered.md">分层交接</a><a href="single.md">串行交接</a><a href="summary.json">总验收记录</a></nav>
</main></html>`;
}
