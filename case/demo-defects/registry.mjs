// 演示用最小可复现缺陷注册表：每次仅作用于独立临时副本，绝不修改 case/app/ 基线源码。
export const DEFECT_PATCHES = {
  baseline: [],
  'defect-quota': [
    {
      relativePath: 'modules/activity/quota-store.mjs',
      expectedSnippet: "if (row.reserved.size >= row.capacity) return {result: 'full', remaining: 0};",
      patchedSnippet: "if (row.reserved.size > row.capacity) return {result: 'full', remaining: 0};",
      description: '名额占用边界由 >= 错写为 >，导致剩余 0 人时仍多准入 1 人',
      fault: {
        task: 'D1-T1',
        file: 'modules/activity/quota-store.mjs',
        symbol: 'reserve()',
      },
    },
  ],
  'defect-narrow': [
    {
      relativePath: 'public/registration.css',
      expectedSnippet: '  .registration-actions .btn { width: 100%; }',
      patchedSnippet: [
        '  .registration-actions { position: relative; }',
        '  .registration-actions .btn { width: 100%; }',
        '  .registration-actions::after {',
        "    content: '';",
        '    position: absolute;',
        '    top: 0;',
        '    left: 0;',
        '    right: 0;',
        '    height: 36px;',
        '    z-index: 5;',
        '    border-radius: 9px;',
        '    background: rgba(255, 244, 214, 0.48);',
        '    border: 1.5px dashed rgba(180, 35, 24, 0.72);',
        '    pointer-events: auto;',
        '  }',
      ].join('\n'),
      description: '仅在 520px 以下窄屏为 .registration-actions 添加可见且接收指针事件的 ::after 覆盖层，遮挡学生报名按钮中心',
      fault: {
        task: 'D2-T3',
        file: 'public/registration.css',
        selector: '.registration-actions::after',
      },
    },
  ],
};

DEFECT_PATCHES['defect-mixed'] = [...DEFECT_PATCHES['defect-quota'], ...DEFECT_PATCHES['defect-narrow']];
DEFECT_PATCHES.restored = [];
export const DEMO_MODE_ORDER = ['baseline', 'defect-quota', 'defect-narrow'];
// 基线独立采样，最后重新启动无补丁副本，避免用基线报告替代复验。
export const ACCEPTANCE_ORDER = ['baseline', 'defect-quota', 'defect-mixed', 'defect-narrow', 'restored'];

export const MODE_DESCRIPTIONS = {
  'defect-mixed': '混合缺陷 · 名额越界与窄屏遮挡共存',
  restored: '两项补丁均撤除 · 独立回归',
  baseline: '基线版本（无缺陷补丁）',
  'defect-quota': '名额边界缺陷版（D1-T1 · quota-store.mjs）',
  'defect-narrow': '窄屏遮挡缺陷版（D2-T3 · registration.css）',
};
