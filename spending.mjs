// 仅保存在本地服务内存中。每次自动执行独立记账，所有并行任务和格式重试共享。
const rounds = new Map();

// 2026-12-15 https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// 保守使用高峰单价。金额以微元累计，避免小额请求四舍五入为零。
function rates(model) {
  if (/^deepseek-(?:v4(?:\.1)?-)?flash(?:-|$)/i.test(model)) return [0.04,2,8];
  if (/^deepseek-v4-pro(?:-|$)/i.test(model)) return [0.30,9,27];
  return null;
}

export function estimate(model, usage) {
  const price = rates(model);
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  if (![input,output].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  const hits = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens;
  const cached = Number.isSafeInteger(hits) && hits >= 0 && hits <= input ? hits : 0;
  const micros = price ? Math.ceil(cached*price[0] + (input-cached)*price[1] + output*price[2]) : null;
  return {input,output,cached,micros};
}

function stopped(message) {
  return Object.assign(new Error(message), {budgetStop:true});
}

function roundFor(budget) {
  if (!budget) return null;
  const {id,fen,calls} = budget;
  if (typeof id !== 'string' || !/^[\w-]{16,80}$/.test(id) || !Number.isInteger(fen) || fen < 1 ||
      fen > 100000 || !Number.isInteger(calls) || calls < 1 || calls > 500) throw stopped('请核对本轮预算和次数限制。');
  const now = Date.now();
  let round = rounds.get(id);
  if (!round) {
    for (const [key,entry] of rounds) if (now-entry.updated > 86400000) rounds.delete(key);
    if (rounds.size >= 1000) throw stopped('本地预算记录已满，请导出进度后重启工作台。');
    round = {fen,calls,used:0,spent:0};
    rounds.set(id,round);
  }
  if (round.fen !== fen || round.calls !== calls) throw stopped('不能在执行中修改预算。');
  round.updated = now;
  return round;
}

export function meterFor(model, budget) {
  const round = roundFor(budget);
  const usage = {calls:0,input:0,output:0,cached:0,micros:0,unknown:0,reserved:0};
  function reserve(messages, maxTokens) {
    // 请求前先按 UTF-8 字节数加消息开销预留输入，并预留整个输出上限。
    const bytes = Buffer.byteLength(JSON.stringify(messages)) + 256;
    const reserve = estimate(model,{prompt_tokens:bytes,completion_tokens:maxTokens}).micros;
    if (round) {
      if (reserve === null) throw stopped('未配置当前模型单价，无法按金额控制自动执行。');
      if (round.used >= round.calls) throw stopped('已达到本轮模型请求次数上限。');
      if (round.spent + reserve > round.fen * 10000) {
        throw stopped('本轮剩余预算不足以预留下一次请求（约 ¥' + (reserve/1e6).toFixed(3) + '，含在途预留）。');
      }
      round.used++;
      round.spent += reserve;
    }
    usage.calls++;
    usage.unknown++;
    usage.reserved += reserve ?? 0;
    return (tokens, rejected = false) => {
      const cost = estimate(model,tokens);
      if (cost) {
        usage.input += cost.input;
        usage.output += cost.output;
        usage.cached += cost.cached;
      }
      if (!rejected && cost?.micros == null) return; // 回执缺失时不能把预留当作可用余额
      const charge = rejected ? 0 : cost.micros;
      usage.unknown--;
      usage.reserved -= reserve ?? 0;
      usage.micros += charge;
      if (round) round.spent += charge - reserve;
    };
  }
  return {usage,reserve};
}
