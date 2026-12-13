// 三号执行基线：两个模块的任务拆分、文件归属、交接输入与各修订版说明。
// contract 文本与服务端登记保持一致；v2 是 CR1 批准后的名额接口。
export const quotaContractV1 =
  'quota.v1：readQuota(activityId) 返回 { remaining: 非负整数 }。reserveSeat(activityId, studentId) 原子占用名额，返回 reserved、duplicate 或 full。';
export const quotaContractV2 =
  'quota.v2：readQuota(activityId) 返回 { remaining: 非负整数, capacity: 正整数, version: 2 }。reserveSeat(activityId, studentId) 原子占用名额，返回 { result: reserved | duplicate | full, remaining: 非负整数 }。';

export const modules = [
  {
    id: 'D1',
    title: '活动管理',
    mainDev: '活动管理主 DEV',
    workers: ['名额存储', '活动接口', '页面外壳'],
  },
  {
    id: 'D2',
    title: '报名管理',
    mainDev: '报名管理主 DEV',
    workers: ['报名登记', '名单与导出', '页面交互'],
  },
];

export const tasks = {
  D1: [
    {
      id: 'D1-T1',
      title: '名额存储与原子占用',
      owner: '活动管理 Worker · 名额存储',
      files: ['modules/activity/quota-store.mjs'],
      dependsOn: [],
      acceptance: ['AC-02'],
      instructions: {
        1: '实现 quota.v1：create(activityId, capacity) 建立名额；read 只返回 remaining；reserve 在同步临界区内完成 duplicate / full / reserved 判定。',
        2: '按 CR1 升级为 quota.v2：read 增加 capacity 与 version=2；reserve 返回 { result, remaining }。占用语义与并发边界不变。',
      },
      boundaries: [
        '只维护 activityId → capacity / reserved 集合，不读取活动标题和时间。',
        '同一个学号重复占用返回 duplicate，不新增名额占用。',
      ],
    },
    {
      id: 'D1-T2',
      title: '活动配置与详情接口',
      owner: '活动管理 Worker · 活动接口',
      files: ['modules/activity/activity-service.mjs', 'modules/activity/routes.mjs', 'data/seed.mjs'],
      dependsOn: ['D1-T1'],
      acceptance: ['AC-01'],
      instructions: {
        1: '实现活动实体校验、列表与详情；GET /api/activities 返回活动与名额，POST 仅组织者可配置活动。名额字段由 quota 透传，不复制一份状态。',
        2: '接口字段随 quota.v2 透传，不复制状态；按 v2 自检核对 capacity 与 version 出现在列表和详情中。',
      },
      boundaries: [
        '活动管理不写报名记录，也不判断报名是否重复。',
        '活动编号、标题、开始时间、名额的校验都在本任务内完成。',
      ],
    },
    {
      id: 'D1-T3',
      title: '页面外壳与活动展示',
      owner: '活动管理 Worker · 页面外壳',
      files: ['server.mjs', 'public/index.html', 'public/style.css', 'public/app.js'],
      dependsOn: ['D1-T2'],
      acceptance: ['AC-01'],
      instructions: {
        1: '实现可直接启动的页面外壳：活动列表、身份切换、活动详情与组织者配置；报名模块尚未交付时不挂载报名接口。页面按桌面与 390px 窄屏两种宽度适配。',
        2: '页面沿用 name / capacity / version 字段展示余量，不硬编码名额字段；按 v2 重新启动服务并核对页面与接口。',
      },
      boundaries: [
        '报名按钮和名单区域只留容器，由报名模块的页脚脚本挂载。',
        '不引入框架或外部 CDN，静态资源由同一个 Node 服务提供。',
      ],
    },
  ],
  D2: [
    {
      id: 'D2-T1',
      upstreamFiles: ['modules/activity/quota-store.mjs', 'modules/activity/activity-service.mjs'],
      title: '报名提交与名额占用',
      owner: '报名管理 Worker · 报名登记',
      files: [
        'modules/registration/index.mjs',
        'modules/registration/registration-service.mjs',
        'modules/registration/routes.mjs',
        'data/seed-registrations.mjs',
      ],
      dependsOn: [],
      acceptance: ['AC-03', 'AC-04'],
      instructions: {
        1: '消费 D1 交付的 quota.v1：仅当 reserve 返回字符串 reserved 时登记报名；duplicate 与 full 不写记录。POST /api/activities/:id/registrations 只接受学生本人身份。',
        2: '按 quota.v2 改造消费端：reserve 改为读取 { result, remaining }；reserved 时才写入记录。报名接口与学生身份校验保持不变。',
      },
      boundaries: [
        '不直接改名额集合，占用全部通过 D1 的 reserve 接口。',
        '报名时间由本服务在写入时生成，种子记录使用固定时间。',
      ],
    },
    {
      id: 'D2-T2',
      upstreamFiles: ['modules/activity/activity-service.mjs', 'data/seed.mjs'],
      title: '名单查询、CSV 与组织者鉴权',
      owner: '报名管理 Worker · 名单与导出',
      files: ['modules/registration/roster.mjs'],
      dependsOn: ['D2-T1'],
      acceptance: ['AC-05'],
      instructions: {
        1: '实现名单列表与 CSV：CSV 表头包含学号、报名时间；只有本活动组织者可以读取或导出，其他身份返回 403。',
        2: 'CR1 不改变名单字段，本任务文件无需修改；按 v2 契约重新验证鉴权、排序与 CSV 内容。',
      },
      boundaries: [
        '鉴权以活动实体上的 organizerId 为准，不信任请求体里的角色声明。',
        'CSV 使用 UTF-8 BOM，行分隔为 CRLF。',
      ],
    },
    {
      id: 'D2-T3',
      upstreamFiles: ['public/index.html', 'public/app.js', 'public/style.css'],
      title: '报名与名单页面',
      owner: '报名管理 Worker · 页面交互',
      files: ['public/registration.js', 'public/registration.css'],
      dependsOn: ['D2-T1', 'D2-T2'],
      acceptance: ['AC-03', 'AC-04', 'AC-05'],
      instructions: {
        1: '在学生活动页挂载报名按钮与结果提示，在组织者身份下挂载名单表格与 CSV 导出；名单字段和空状态都要可见。',
        2: '接口变更后页面不改结构，只重新验证报名成功提示、名单表格与导出按钮仍使用当前字段。',
      },
      boundaries: [
        '页面不缓存名单，每次进入活动都重新请求接口。',
        '导出使用当前身份请求头，不把角色写进 URL 参数作为授权依据。',
      ],
    },
  ],
};

export const moduleUpstream = {D1: null, D2: 'D1'};

export const acceptanceTasks = {
  'AC-01': ['D1-T2', 'D1-T3'],
  'AC-02': ['D1-T1'],
  'AC-03': ['D2-T1', 'D2-T3'],
  'AC-04': ['D2-T1', 'D2-T3'],
  'AC-05': ['D2-T2', 'D2-T3'],
};

export const changeRequest = {
  moduleId: 'D1',
  summary: '名额接口升级到 quota.v2：readQuota 增加 capacity 与 version，reserveSeat 改为返回结构化结果。',
  contract: quotaContractV2,
  actor: '活动管理主 DEV',
};

export function taskById(id) {
  for (const list of Object.values(tasks)) {
    const found = list.find(task => task.id === id);
    if (found) return found;
  }
  return null;
}
