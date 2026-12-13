// 5 号缺陷台账状态机：派发 → 复用局部回退 → 按条复验 → 逐条关闭。
// 回退直接调用 interaction.mjs 的 rollbackTask / rollbackScope，不在本模块另写一套。
import { buildArrangement as buildCaseArrangement } from './arrangement.mjs';
import { DEFECT_CATEGORIES, extractDefects } from './defects.mjs';
import { taskById } from '../dev/tasks.mjs';
import { rollbackScope, rollbackTask } from '../../interaction.mjs';
import { takeStructuredEvents } from '../../observability.mjs';

export const MAX_FAILURES_BEFORE_HUMAN = 2;
export const DECISIONS = Object.freeze(['reassign', 'retry', 'waive']);
export const DECISION_LABELS = Object.freeze({ reassign: '改派', retry: '重试', waive: '豁免' });
// 三种人工决策各有独立理由字段；reason 是兼容旧调用的通用别名。
export const DECISION_REASON_FIELDS = Object.freeze({
  reassign: 'reassignReason', retry: 'retryReason', waive: 'waiveReason',
});
export const VERDICTS = Object.freeze(['passed', 'failed', 'unclear']);

const STATUS = Object.freeze({
  DETECTED: 'detected',
  ASSIGNED: 'assigned',
  FAILED: 'failed',
  PASSED: 'passed',
  CLOSED: 'closed',
  HUMAN: 'needs_human_decision',
  WAIVED: 'waived',
});

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

// 两人同时争抢最后一席，先到者可能不同。API 套件另行核对获胜者与名单一致。
function sameRaceOutcome(actual, expected) {
  if (!actual || actual.rosterStudentIds?.length !== 1 ||
      !['S-RACE-1', 'S-RACE-2'].includes(actual.rosterStudentIds[0])) return false;
  const normalize = sig => ({
    reservedCount: sig.reservedCount, fullCount: sig.fullCount,
    remaining: sig.remaining, rosterCount: sig.rosterCount,
    responses: sig.statuses?.map((status, i) => [status, sig.results?.[i]]).sort(),
  });
  return sameJson(normalize(actual), normalize(expected));
}

function checkpointFor(defect) {
  return { id: `RV-${defect.id}`, review: { target: defect.targetTask } };
}

function normalizeEvent(event, sequence) {
  return {
    sequence,
    event_type: event.event_type,
    entity_ref: event.entity_ref ?? null,
    t_id: event.t_id ?? null,
    batch_id: event.batch_id ?? null,
    from_status: event.from_status ?? null,
    to_status: event.to_status ?? null,
    actor: event.actor ?? 'system',
    reason_code: event.reason_code ?? null,
    affected_task_ids: [...(event.affected_task_ids ?? [])],
    evidence_ref: event.evidence_ref ?? null,
  };
}

export class DefectLedger {
  constructor({ report, sourcePath = null, runId = null, arrangement = null, mixed = false }) {
    if (!report || !Array.isArray(report.runs)) throw new Error('缺少验收报告，无法建立缺陷台账');
    this.arrangement = { ...(arrangement ?? buildCaseArrangement()) };
    this.state = {
      schemaVersion: 1,
      reviewRunId: runId ?? `review-${report.runId}`,
      source: {
        reportPath: sourcePath,
        sourceRunId: report.runId,
        specId: report.specId ?? 'SPEC-CAMPUS',
        specVersion: report.specVersion ?? 'v1.0',
        gitCommit: report.gitCommit ?? null,
      },
      arrangement: this.arrangement,
      defects: extractDefects(report, {mixed}).map(defect => ({
        ...defect,
        status: STATUS.DETECTED,
        failures: 0,
        rounds: [],
        rollback: null,
        decision: null,
      })),
      timeline: [],
      events: [],
    };
  }

  get defects() {
    return this.state.defects;
  }

  defect(defectId) {
    const found = this.state.defects.find(item => item.id === defectId);
    if (!found) throw new Error(`台账中没有缺陷 ${defectId}`);
    return found;
  }

  statusSnapshot() {
    return Object.fromEntries(this.state.defects.map(defect => [defect.id, defect.status]));
  }

  record(action, defectId, detail) {
    this.state.timeline.push({
      step: this.state.timeline.length + 1,
      action,
      defectId,
      detail: detail ?? null,
      statusAfter: this.statusSnapshot(),
    });
  }

  // 把缺陷派到实际交付该代码的实现任务；归属不清时派发本身就是一次人工决策。
  assign(defectId, taskId) {
    const defect = this.defect(defectId);
    const task = taskById(taskId);
    if (!task) throw new Error(`任务 ${taskId} 不在 3 号任务基线中，不能派发缺陷`);
    if (defect.status !== STATUS.DETECTED && defect.status !== STATUS.HUMAN) {
      throw new Error(`${defectId} 当前状态为 ${defect.status}，不能重复派发`);
    }
    defect.targetTask = task.id;
    defect.targetTitle = task.title;
    defect.owner = task.owner;
    defect.files = [...task.files];
    defect.ownership = defect.ownership === 'unclear' ? 'resolved_by_assign' : defect.ownership;
    defect.status = STATUS.ASSIGNED;
    this.record('assign', defectId, { taskId: task.id, owner: task.owner });
    return defect;
  }

  // 复用 2/3 号已有的局部回退：目标实现置为待修复，依赖它的任务按前置关系失效。
  planRollback(defectId, note) {
    const defect = this.defect(defectId);
    if (!defect.targetTask || ![STATUS.ASSIGNED, STATUS.FAILED, STATUS.HUMAN].includes(defect.status)) {
      throw new Error(`${defectId} 尚未派发到实现任务，或当前状态不允许回退`);
    }
    if (typeof note !== 'string' || !note.trim()) throw new Error('请填写定位依据或失败现象');

    const checkpoint = checkpointFor(defect);
    const baseRuntime = Object.fromEntries(Object.keys(this.arrangement.dependencies).map(id => [id, {
      status: 'done', attempts: 1, notes: [],
    }]));
    const runtime = {
      ...baseRuntime,
      [checkpoint.id]: { status: 'failed', attempts: 1, notes: [] },
    };
    const extendedArrangement = {
      dependencies: {
        ...this.arrangement.dependencies,
        [checkpoint.id]: [defect.targetTask],
      },
      rounds: [...this.arrangement.rounds.map(batch => [...batch]), [checkpoint.id]],
    };
    const preview = rollbackScope(defect.targetTask, this.arrangement);
    const result = rollbackTask(checkpoint, defect.targetTask, note.trim(), runtime, extendedArrangement);
    const affected = result.affected.filter(id => id !== checkpoint.id);

    // rollbackTask 写出的结构化事件交给本台账留档，去掉随机事件号与时钟保证可重放。
    const events = takeStructuredEvents()
      .filter(event => event.event_type === 'ROLLBACK_EXECUTED' && event.entity_ref === defect.targetTask)
      .map((event, index) => normalizeEvent(event, this.state.events.length + index + 1));
    this.state.events.push(...events);

    // 轮次编号沿用 interaction.mjs 的派生规则，避免与既有回退历史撞号。
    const rollbackCount = (result.runtime[defect.targetTask]?.notes ?? [])
      .filter(item => item.action === 'rollback').length;
    defect.rollback = {
      id: `RB-${defect.targetTask}-${rollbackCount}`,
      target: defect.targetTask,
      affected,
      previewMatched: sameJson(
        [...preview].sort(),
        [...affected].filter(id => this.arrangement.dependencies[id]).sort(),
      ),
      note: note.trim(),
      reusedFrom: 'interaction.mjs/rollbackTask + rollbackScope',
      targetStatusAfter: result.runtime[defect.targetTask]?.status ?? null,
    };
    this.record('rollback', defectId, {
      rollbackId: defect.rollback.id,
      target: defect.targetTask,
      affected,
    });
    return defect.rollback;
  }

  signatureOf(defect, kind) {
    const key = kind === 'passed' ? 'expectedPassSignature' : 'observedSignature';
    return Object.fromEntries(defect.cases.map(item => [item.tcId, item[key]]));
  }

  // 按条复验：逐用例比较实测签名与基线通过签名；重复失败或归属不清转入人工决策。
  reverify(defectId, { verdict, signatures = null, note = '', measurement = null } = {}) {
    const defect = this.defect(defectId);
    if (![STATUS.ASSIGNED, STATUS.FAILED, STATUS.HUMAN].includes(defect.status)) {
      throw new Error(`${defectId} 当前状态为 ${defect.status}，不能复验`);
    }
    if (!VERDICTS.includes(verdict)) throw new Error('复验结论必须是 passed / failed / unclear');
    if (typeof note !== 'string' || note.length > 2000) throw new Error('复验说明无效');

    const compared = signatures ?? this.signatureOf(defect, verdict);
    let effectiveVerdict = verdict;
    const expected = this.signatureOf(defect, 'passed');
    const mismatched = Object.keys(expected).filter(tcId => {
      if (expected[tcId] === null) return false;
      if (measurement && tcId === 'TC-LAST-SEAT') {
        return !sameRaceOutcome(compared?.[tcId], expected[tcId]);
      }
      return !sameJson(compared?.[tcId], expected[tcId]);
    });
    if (verdict === 'passed' && mismatched.length) {
      effectiveVerdict = 'failed';
    }

    const round = defect.rounds.length + 1;
    // 逐条复验证据：把 4 号证据路径、本轮观测签名与复验轮次绑定，供摘要一对一回指。
    const evidence = defect.cases.map(item => ({
      tcId: item.tcId,
      round,
      sourceRunId: defect.sourceRunId,
      sourceMode: measurement?.mode ?? defect.mode,
      evidencePaths: [...(measurement?.paths[item.tcId] ?? item.evidencePaths)],
      observedSignature: compared?.[item.tcId] ?? null,
      expectedPassSignature: item.expectedPassSignature ?? null,
      fault: item.fault ?? null,
    }));
    const entry = {
      round,
      verdict: effectiveVerdict,
      signatures: compared,
      checkedCases: defect.cases.map(item => item.tcId),
      mismatchedCases: mismatched,
      evidence,
      note: note.trim(),
      escalated: false,
    };

    if (defect.ownership === 'unclear' || effectiveVerdict === 'unclear') {
      defect.status = STATUS.HUMAN;
      entry.escalated = true;
      entry.escalationReason = '归属不清或复验结论不明确，保留人工决策入口';
    } else if (effectiveVerdict === 'passed') {
      defect.status = STATUS.PASSED;
    } else {
      defect.failures += 1;
      if (defect.failures >= MAX_FAILURES_BEFORE_HUMAN) {
        defect.status = STATUS.HUMAN;
        entry.escalated = true;
        entry.escalationReason = `连续 ${defect.failures} 次复验失败，保留人工决策入口`;
      } else {
        defect.status = STATUS.FAILED;
      }
    }

    defect.rounds.push(entry);
    this.record('reverify', defectId, {
      round,
      verdict: effectiveVerdict,
      escalated: entry.escalated,
      status: defect.status,
    });
    return entry;
  }

  // 人工决策入口：改派 / 重试 / 豁免三种动作各有独立理由字段。
  decide(defectId, options = {}) {
    const {
      decision, targetTask = null, reason = '', actor = 'human',
      reassignReason = '', retryReason = '', waiveReason = '',
    } = options;
    const defect = this.defect(defectId);
    if (!DECISIONS.includes(decision)) throw new Error('人工决策必须是 reassign / retry / waive');
    if (![STATUS.HUMAN, STATUS.FAILED].includes(defect.status)) {
      throw new Error(`${defectId} 当前无需人工决策`);
    }
    const reasonFields = { reassign: reassignReason, retry: retryReason, waive: waiveReason };
    const actionReason = String(reasonFields[decision] || reason).trim();
    if (!actionReason || actionReason.length > 2000) {
      throw new Error(`${DECISION_LABELS[decision]}决策必须写明理由`);
    }

    if (decision === 'reassign') {
      const task = taskById(targetTask);
      if (!task) throw new Error(`改派目标 ${targetTask} 不在任务基线中`);
      defect.targetTask = task.id;
      defect.targetTitle = task.title;
      defect.owner = task.owner;
      defect.files = [...task.files];
      defect.ownership = 'resolved_by_human';
      defect.status = STATUS.ASSIGNED;
    } else if (decision === 'retry') {
      defect.status = STATUS.ASSIGNED;
    } else {
      defect.status = STATUS.WAIVED;
    }
    defect.failures = 0;
    defect.decision = {
      decision,
      label: DECISION_LABELS[decision],
      targetTask,
      reason: actionReason,
      reassignReason: decision === 'reassign' ? actionReason : reassignReason || null,
      retryReason: decision === 'retry' ? actionReason : retryReason || null,
      waiveReason: decision === 'waive' ? actionReason : waiveReason || null,
      actor,
    };
    this.record('decide', defectId, defect.decision);
    return defect.decision;
  }

  // 只有复验通过的缺陷可以单独关闭；关闭不影响另一条的处理状态。
  close(defectId, note = '') {
    const defect = this.defect(defectId);
    if (defect.status !== STATUS.PASSED) throw new Error(`${defectId} 尚未复验通过，不能关闭`);
    if (typeof note !== 'string' || note.length > 2000) throw new Error('关闭说明无效');
    defect.status = STATUS.CLOSED;
    defect.closedNote = note.trim();
    this.record('close', defectId, { note: note.trim() });
    return defect;
  }

  summary() {
    const counts = Object.fromEntries(Object.values(STATUS).map(status => [status, 0]));
    for (const defect of this.state.defects) counts[defect.status] += 1;
    const milestone = this.state.timeline.find(step =>
      step.action === 'close' && Object.values(step.statusAfter).some(status =>
        status !== STATUS.CLOSED && status !== STATUS.WAIVED));
    const byCategory = Object.fromEntries(Object.entries(DEFECT_CATEGORIES)
      .map(([code, label]) => [code, {
        label,
        total: this.state.defects.filter(defect => defect.category === code).length,
        closed: this.state.defects.filter(defect =>
          defect.category === code && defect.status === STATUS.CLOSED).length,
      }]));
    return {
      total: this.state.defects.length,
      counts,
      byCategory,
      firstClosedWhileOthersPending: milestone ? {
        step: milestone.step,
        defectId: milestone.defectId,
        statusAfter: milestone.statusAfter,
      } : null,
      finalVerdict: this.state.defects.every(defect => defect.status === STATUS.CLOSED)
        ? 'passed'
        : 'pending',
      pendingDefectIds: this.state.defects
        .filter(defect => defect.status !== STATUS.CLOSED)
        .map(defect => defect.id),
    };
  }

  toJSON() {
    return structuredClone({
      ...this.state,
      summary: this.summary(),
    });
  }
}
