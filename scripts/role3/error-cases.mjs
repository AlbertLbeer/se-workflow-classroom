// 三号：记录 M4 实际收到的规格/前置文件，以及五类典型输入或格式错误的归因。
// 不调用外部模型；只验证交接层的校验与分类。
import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {
  buildModuleHandoff, validateModuleCandidate, validateModuleInspection,
  classifyHandoffError, HandoffError,
} from '../../module-handoff.mjs';
import {RECORD_DIR} from './source-map.mjs';

const readJson = async relativePath => JSON.parse(await readFile(path.join(RECORD_DIR, relativePath), 'utf8'));
const generateRecord = await readJson('handoff/M4-1-generate.json');
const inspectRecord = await readJson('handoff/M4-1-inspect.json');
const repairRecord = await readJson('handoff/M4-1-repair.json');
const job = structuredClone(generateRecord.input);
if (job.handoff) delete job.handoff;

const candidate = inspectRecord.input.candidate;
const cases = [];

function recordCase(category, inputSummary, run, fixed) {
  try {
    run();
    throw new Error('预期应抛错，但实际通过');
  } catch (error) {
    if (!(error instanceof HandoffError)) throw error;
    const classified = classifyHandoffError(error, job);
    if (classified.category !== category) {
      throw new Error(`分类不符：期望 ${category}，实际 ${classified.category}（${error.message}）`);
    }
    cases.push({
      category, taskId: classified.taskId, action: classified.action,
      error: classified.message, inputSummary, fixed,
    });
  }
}

recordCase('MISSING_CONTRACT',
  {moduleId: job.module.id, contract: '（故意清空）', acceptance: job.module.acceptance},
  () => buildModuleHandoff({...job, module: {...job.module, contract: ''}}, 'generate'),
  '先在 1/2 号侧补齐并冻结接口契约，再重新派发；不得让 Agent 猜接口。');

const huge = 'x'.repeat(260000);
recordCase('CONTEXT_TOO_LONG',
  {moduleId: job.module.id, addedFile: {path: 'src/huge-context.js', chars: huge.length}, limit: 240000},
  () => buildModuleHandoff({...job, inputs: [...job.inputs, {moduleId: 'BIG', revision: 1, contract: '测试超长上下文',
    evidence: {provenance: 'agent', revision: 1, files: [{path: 'src/huge-context.js', content: huge}]}}]}, 'generate'),
  '拒绝超长上下文并给出最大来源；只保留本模块必需源码，压缩重复说明或改用增量修订。');

const badPathCandidate = structuredClone(candidate);
badPathCandidate.files = badPathCandidate.files.map((file, index) => index === 0
  ? {...file, path: '../escape.js'} : file);
recordCase('INVALID_PATH',
  {candidateFiles: badPathCandidate.files.map(file => file.path), changedPath: '../escape.js'},
  () => validateModuleCandidate(badPathCandidate, job.module, {taskId: job.module.id}),
  '拒绝绝对路径、.. 和重复路径，并按任务号报错；要求生成端按工作区相对路径重交。');

const badInspection = structuredClone(inspectRecord.output);
badInspection.files = badInspection.files.slice(0, 1);
recordCase('INVALID_FORMAT',
  {candidatePaths: candidate.files.map(file => file.path), returnedPaths: badInspection.files.map(file => file.path),
    verdict: badInspection.verdict},
  () => validateModuleInspection(badInspection, candidate, {taskId: job.module.id}),
  '检验端必须逐文件覆盖候选路径；缺项、重复、未知路径或空 finding 都拒收并反馈具体字段。');

const stale = classifyHandoffError(new Error('回包运行、任务或版本不匹配，交付已拒绝'), job);
if (stale.category !== 'STALE_REVISION') throw new Error('旧版本分类不符：' + stale.category);
cases.push({
  category: 'STALE_REVISION', taskId: stale.taskId, action: stale.action,
  error: stale.message, inputSummary: {dispatch: job.dispatch, currentAttempt: job.attempt},
  fixed: '丢弃旧轮次/旧版本回包，只接受与当前 dispatch 标识一致的真实交付。',
});

const report = {
  generatedAt: new Date().toISOString(),
  chosenTask: 'M4',
  why: 'M4 同时依赖批准退货、实付金额、渠道 refund/lookup 接口和 AC-07/08，且需要处理“首次成功但响应丢失”，是生成端最容易失败的任务。',
  actualReceived: {
    dispatch: job.dispatch, project: job.project,
    acceptance: job.module.acceptance, design: job.module.design, contract: job.module.contract,
    policyRules: job.policyRules,
    prerequisiteModules: job.inputs.map(input => ({moduleId: input.moduleId, revision: input.revision,
      files: input.evidence.files.map(file => ({path: file.path, chars: file.content.length}))})),
    contractInputs: job.contractInputs,
    requiredFiles: generateRecord.input.requiredFiles,
    generateContextChars: generateRecord.meta?.inputChars ?? generateRecord.inputChars ?? null,
    inspectCandidate: {verdict: inspectRecord.output.verdict, files: candidate.files.map(file => file.path)},
    repairInput: {previousFiles: repairRecord.input.previous.files.map(file => file.path),
      findings: repairRecord.input.inspection.files,
      failureEvidenceTests: repairRecord.input.failureEvidence[0]?.failedTests ?? []},
  },
  cases,
};
await writeFile(path.join(RECORD_DIR, 'input-errors.json'), JSON.stringify(report, null, 2) + '\n');
console.log('输入错误分类：' + cases.map(item => item.category).join('、'));
