// 把 3 号任务交接关系转成 interaction.mjs 需要的编排结构（dependencies + rounds）。
// D2-T1 的交接包消费 D1 交付的名额存储，因此跨模块依赖在这里显式保留。
import { tasks as devTasks } from '../dev/tasks.mjs';

export const CROSS_MODULE_DEPENDENCIES = Object.freeze({
  'D2-T1': ['D1-T1'],
});

export function buildArrangement() {
  const dependencies = {};
  for (const list of Object.values(devTasks)) {
    for (const task of list) {
      dependencies[task.id] = [...(task.dependsOn ?? [])];
    }
  }
  for (const [id, extra] of Object.entries(CROSS_MODULE_DEPENDENCIES)) {
    if (!dependencies[id]) throw new Error(`任务基线中不存在 ${id}`);
    dependencies[id] = [...new Set([...dependencies[id], ...extra])];
  }

  const remaining = new Set(Object.keys(dependencies));
  const rounds = [];
  while (remaining.size) {
    const batch = [...remaining]
      .filter(id => (dependencies[id] ?? []).every(parent => !remaining.has(parent)))
      .sort();
    if (!batch.length) throw new Error('任务依赖存在环，无法构建局部回退编排');
    rounds.push(batch);
    for (const id of batch) remaining.delete(id);
  }
  return { dependencies, rounds };
}
