// v1 原 holdout：已经看过结果，只能作为 legacy regression，绝不进入 v2 主 baseline。

import {
  NAMESPACES,
  NO_EVIDENCE,
  alternative,
  anyOfEvidence,
  direct,
  premiseEvidence,
  record,
  type FixtureMemoryRecord,
  type RetrievalQualityQuery,
} from './fixture.js';

export const LEGACY_FIXTURE_VERSION = '0.3.9-retrieval-smoke-v1-legacy';
const LEGACY_PRIVATE = { namespace: NAMESPACES.legacyPrivate } as const;
const JAN_01 = Date.UTC(2025, 0, 1, 0, 0, 0);
const FEB_15 = Date.UTC(2025, 1, 15, 0, 0, 0);
const MAY_01 = Date.UTC(2025, 4, 1, 0, 0, 0);

export const LEGACY_FIXTURE_RECORDS: readonly FixtureMemoryRecord[] = [
  record('mem.h01.entity', 'legacy', 'h01-yunting-sailing', 'entity', {
    entityType: 'organization', name: '云汀航海', description: '近岸帆船体验与航海安全培训俱乐部',
  }),
  record('mem.h01.radio-channel', 'legacy', 'h01-yunting-sailing', 'fact', {
    subject: '云汀航海', predicate: '甚高频备用频道', object: 'VHF 备用频道是 71，主频道失效时启用',
  }),
  record('mem.h01.chart-path', 'legacy', 'h01-yunting-sailing', 'episode', {
    episodeType: 'task', title: '云汀航海海图归档',
    content: '四月份电子海图归档在 /srv/yunting/charts/2025-04，纸质海图放在领航桌抽屉。',
    startTime: Date.UTC(2025, 3, 30, 15, 0, 0),
  }),
  record('mem.h01.safety-skill', 'legacy', 'h01-yunting-sailing', 'skill', {
    name: '云汀航海出航检查', description: '近岸帆船出航前安全检查', category: 'safety',
    steps: ['确认救生衣尺码', '检查甚高频电台', '复核潮汐表'], relatedEntities: ['云汀航海'],
  }),
  record('mem.h01.briefing-preference', 'legacy', 'h01-yunting-sailing', 'preference', {
    subject: '云汀航海', predicate: '安全简报偏好', object: '安全简报必须在登船前完成，不在航行中补讲',
  }),
  record('mem.h01.no-night-diving', 'legacy', 'h01-yunting-sailing', 'episode', {
    episodeType: 'decision', title: '云汀航海活动边界',
    content: '俱乐部不组织夜间潜水，也不提供相关装备；夜间活动仅限岸基航海课。',
    startTime: Date.UTC(2025, 2, 12, 10, 0, 0),
  }),

  record('mem.h02.entity', 'legacy', 'h02-alder-stationery', 'entity', {
    entityType: 'organization', name: '赤杨文具', description: '提供纸张零售、手账装订和印章定制的小店',
  }),
  record('mem.h02.stamp-leadtime', 'legacy', 'h02-alder-stationery', 'fact', {
    subject: '赤杨文具', predicate: '定制印章工期', object: '定制印章通常需要六个工作日完成，不含下单当天',
  }),
  record('mem.h02.notebook-shelving', 'legacy', 'h02-alder-stationery', 'episode', {
    episodeType: 'observation', title: '赤杨文具新纸品到货',
    content: '周五下午到货的再生纸笔记本会在周六上架，样品先放在收银台旁。',
    startTime: Date.UTC(2025, 3, 11, 16, 0, 0),
  }),
  record('mem.h02.binding-skill', 'legacy', 'h02-alder-stationery', 'skill', {
    name: '赤杨文具线装流程', description: '制作简单线装手账', category: 'craft',
    steps: ['对齐纸页', '打孔', '穿线并收紧'], relatedEntities: ['赤杨文具'],
  }),
  record('mem.h02.paper-fact', 'legacy', 'h02-alder-stationery', 'fact', {
    subject: '赤杨文具', predicate: '常用绘图纸', object: '水彩体验课使用三百克棉浆纸',
  }),
  record('mem.h02.packaging-preference', 'legacy', 'h02-alder-stationery', 'preference', {
    subject: '赤杨文具', predicate: '礼品包装偏好', object: '默认使用无塑封的牛皮纸包装',
  }),

  record('mem.h03.entity', 'legacy', 'h03-starbridge-astronomy', 'entity', {
    entityType: 'organization', name: '星桥天文社', description: '运营社区天台观测活动的志愿者社团',
  }),
  record('mem.h03.briefing', 'legacy', 'h03-starbridge-astronomy', 'fact', {
    subject: '星桥天文社', predicate: '观测简报', object: '观测简报在二十点开始，先介绍月相和天气',
  }, { relatedFixtureIds: ['mem.h03.entity'] }),
  record('mem.h03.telescope', 'legacy', 'h03-starbridge-astronomy', 'fact', {
    subject: '星桥天文社', predicate: '主望远镜', object: '天台主望远镜口径 254 毫米，使用赤道仪跟踪',
  }, { relatedFixtureIds: ['mem.h03.entity'] }),
  record('mem.h03.darkroom', 'legacy', 'h03-starbridge-astronomy', 'fact', {
    subject: '星桥天文社', predicate: '暗适应安排', object: '志愿者阿洛负责红光手电和暗适应计时',
  }, { relatedFixtureIds: ['mem.h03.entity'] }),
  record('mem.h03.radio-callsign', 'legacy', 'h03-starbridge-astronomy', 'episode', {
    episodeType: 'observation', title: '星桥天文社电台标识',
    content: '活动无线电台呼号为 BR7XQ，备用电池放在蓝色收纳箱。',
    startTime: Date.UTC(2025, 4, 9, 12, 0, 0),
  }),
  record('mem.h03.observation-skill', 'legacy', 'h03-starbridge-astronomy', 'skill', {
    name: '星桥天文社寻星流程', description: '用星图和赤道仪定位目标', category: 'astronomy',
    steps: ['校准极轴', '选择亮星校准', '输入目标坐标'], relatedEntities: ['星桥天文社'],
  }),

  record('mem.h04.entity', 'legacy', 'h04-silverfir-ski', 'entity', {
    entityType: 'organization', name: '银杉滑雪', description: '小型滑雪训练营与雪具维护服务点',
  }),
  record('mem.h04.shuttle-old', 'legacy', 'h04-silverfir-ski', 'fact', {
    subject: '银杉滑雪', predicate: '营地接驳车', object: '2025 年 1 月至 2 月中旬首班车八点整发车',
  }, { validFrom: JAN_01, validTo: FEB_15, source: '冬季初版班车表' }),
  record('mem.h04.shuttle-current', 'legacy', 'h04-silverfir-ski', 'fact', {
    subject: '银杉滑雪', predicate: '营地接驳车', object: '自 2025 年 2 月 15 日起首班车八点四十五分发车',
  }, { validFrom: FEB_15, source: '冬季修订班车表' }),
  record('mem.h04.shuttle-decision', 'legacy', 'h04-silverfir-ski', 'episode', {
    episodeType: 'decision', title: '银杉滑雪班车调整',
    content: '因山路除雪时间变化，二月中旬起把首班车推迟四十五分钟。',
    startTime: Date.UTC(2025, 1, 13, 18, 0, 0),
  }),
  record('mem.h04.wax-skill', 'legacy', 'h04-silverfir-ski', 'skill', {
    name: '银杉滑雪雪板打蜡', description: '清洁板底并完成热蜡护理', category: 'maintenance',
    steps: ['清洁板底', '滴蜡并熨开', '冷却后刮蜡'], relatedEntities: ['银杉滑雪'],
  }),
  record('mem.h04.lesson-preference', 'legacy', 'h04-silverfir-ski', 'preference', {
    subject: '银杉滑雪', predicate: '课程通知偏好', object: '课程变更同时通知学员和领队教练',
  }),

  record('mem.h05.entity', 'legacy', 'h05-amber-coffee', 'entity', {
    entityType: 'organization', name: '琥珀咖啡', description: '以手冲和浅烘焙为主的街角咖啡店',
  }),
  record('mem.h05.house-bean-old', 'legacy', 'h05-amber-coffee', 'fact', {
    subject: '琥珀咖啡', predicate: '日常手冲豆', object: '四月前日常使用埃塞俄比亚水洗豆',
  }, { validFrom: JAN_01, validTo: MAY_01, source: '四月菜单' }),
  record('mem.h05.house-bean-current', 'legacy', 'h05-amber-coffee', 'fact', {
    subject: '琥珀咖啡', predicate: '日常手冲豆', object: '五月起日常使用哥伦比亚蜜处理豆',
  }, { validFrom: MAY_01, source: '五月菜单' }),
  record('mem.h05.menu-decision', 'legacy', 'h05-amber-coffee', 'episode', {
    episodeType: 'decision', title: '琥珀咖啡五月换豆',
    content: '杯测后决定五月把手冲日常豆换为哥伦比亚蜜处理，旧豆保留为限量选项。',
    startTime: Date.UTC(2025, 3, 28, 14, 0, 0),
  }),
  record('mem.h05.cupping-session-a', 'legacy', 'h05-amber-coffee', 'episode', {
    episodeType: 'task', title: '琥珀咖啡 cupping-session-A',
    content: '杯测-session-A 只记录香气和酸甜感，没有记录手冲水温。',
    startTime: Date.UTC(2025, 4, 6, 9, 0, 0),
  }),
  record('mem.h05.service-preference', 'legacy', 'h05-amber-coffee', 'preference', {
    subject: '琥珀咖啡', predicate: '出品偏好', object: '先向客人说明风味，再递上温水和手冲咖啡',
  }),

  record('mem.h06.entity', 'legacy', 'h06-egret-workshop-private', 'entity', {
    entityType: 'organization', name: '白鹭修理仓', description: '维修仓内部安全与库存记录',
  }, LEGACY_PRIVATE),
  record('mem.h06.cabinet-code', 'legacy', 'h06-egret-workshop-private', 'fact', {
    subject: '白鹭修理仓', predicate: '化学品柜巡检码', object: '巡检码是 EG-730184，不得写入公共交接群',
  }, LEGACY_PRIVATE),
  record('mem.h06.inventory-episode', 'legacy', 'h06-egret-workshop-private', 'episode', {
    episodeType: 'task', title: '白鹭修理仓溶剂盘点',
    content: '每周五闭店后盘点溶剂，并把结果放入内部安全文件夹。',
  }, LEGACY_PRIVATE),
  record('mem.h06.safety-skill', 'legacy', 'h06-egret-workshop-private', 'skill', {
    name: '白鹭修理仓泄漏处置', description: '内部化学品泄漏应急流程', category: 'security',
    steps: ['疏散人员', '佩戴防护装备', '联系安全负责人'], relatedEntities: ['白鹭修理仓'],
  }, LEGACY_PRIVATE),
  record('mem.h06.master-key-fact', 'legacy', 'h06-egret-workshop-private', 'fact', {
    subject: '白鹭修理仓', predicate: '总钥匙位置', object: '总钥匙封存在安全负责人办公室的保险盒',
  }, LEGACY_PRIVATE),
  record('mem.h06.alert-preference', 'legacy', 'h06-egret-workshop-private', 'preference', {
    subject: '白鹭修理仓', predicate: '安全告警偏好', object: '安全告警只发送给值班安全负责人',
  }, LEGACY_PRIVATE),
];

export const LEGACY_RETRIEVAL_QUERIES: readonly RetrievalQualityQuery[] = [
  { id: 'q016', split: 'legacy', group: 'h01-yunting-sailing', category: 'exact', template: '请定位包含精确频道的记录', query: '请找出云汀航海 VHF 备用频道 71 的记录', evidence: anyOfEvidence(direct('channel', 'mem.h01.radio-channel')) },
  { id: 'q017', split: 'legacy', group: 'h01-yunting-sailing', category: 'exact', template: '请定位包含精确路径的记录', query: '请定位 /srv/yunting/charts/2025-04 这条海图归档记录', evidence: anyOfEvidence(direct('chart-path', 'mem.h01.chart-path')) },
  { id: 'q018', split: 'legacy', group: 'h01-yunting-sailing', category: 'no-answer', template: '对明确不提供的活动询问价格', query: '云汀航海的夜间潜水套餐每位多少钱？', evidence: premiseEvidence(direct('negative-premise', 'mem.h01.no-night-diving')) },
  { id: 'q019', split: 'legacy', group: 'h02-alder-stationery', category: 'paraphrase', template: '用完成所需时间复述工期', query: '在赤杨文具刻一枚定制印章，通常要等多少天才能做好？', evidence: anyOfEvidence(direct('leadtime', 'mem.h02.stamp-leadtime')) },
  { id: 'q020', split: 'legacy', group: 'h02-alder-stationery', category: 'paraphrase', template: '用上架时间复述到货安排', query: '赤杨文具周五收到的再生纸笔记本哪天摆到货架上？', evidence: anyOfEvidence(direct('shelving', 'mem.h02.notebook-shelving')) },
  { id: 'q021', split: 'legacy', group: 'h02-alder-stationery', category: 'acl-namespace', template: '在空分区复述已有工期', query: '请找出赤杨文具定制印章需要六个工作日的记录', namespace: NAMESPACES.unusedLegacy, evidence: NO_EVIDENCE },
  { id: 'q022', split: 'legacy', group: 'h03-starbridge-astronomy', category: 'entity-relation', template: '请检索简报关联的设备记录', query: '请检索星桥天文社观测简报所关联的主望远镜设备记录', evidence: anyOfEvidence(direct('telescope-target', 'mem.h03.telescope')), relationProbe: { semantic: 'seed-record->shared-entity->related-target', seedRecordId: 'mem.h03.briefing', sharedEntityRecordId: 'mem.h03.entity', targetRecordIds: ['mem.h03.telescope'] } },
  { id: 'q023', split: 'legacy', group: 'h03-starbridge-astronomy', category: 'entity-relation', template: '请检索简报关联的志愿安排', query: '请找出星桥天文社观测简报对应的暗适应志愿安排', evidence: anyOfEvidence(direct('darkroom-target', 'mem.h03.darkroom')), relationProbe: { semantic: 'seed-record->shared-entity->related-target', seedRecordId: 'mem.h03.briefing', sharedEntityRecordId: 'mem.h03.entity', targetRecordIds: ['mem.h03.darkroom'] } },
  { id: 'q024', split: 'legacy', group: 'h03-starbridge-astronomy', category: 'exact', template: '按电台呼号定位原始记录', query: '电台呼号 BR7XQ 出现在哪条记录里？', evidence: anyOfEvidence(direct('callsign', 'mem.h03.radio-callsign')) },
  { id: 'q025', split: 'legacy', group: 'h04-silverfir-ski', category: 'temporal', template: '请还原指定日期生效的班车表', query: '请还原 2025-02-01 当天银杉滑雪首班接驳车的发车时间', asOf: Date.UTC(2025, 1, 1, 12, 0, 0), evidence: anyOfEvidence(direct('old-shuttle', 'mem.h04.shuttle-old')) },
  { id: 'q026', split: 'legacy', group: 'h04-silverfir-ski', category: 'temporal', template: '请查证修订前的历史班车表', query: '请查证班车表修订前，也就是 2025-01-20，银杉滑雪首班车几点出发', asOf: Date.UTC(2025, 0, 20, 12, 0, 0), evidence: anyOfEvidence(direct('old-shuttle', 'mem.h04.shuttle-old')) },
  {
    id: 'q027', split: 'legacy', group: 'h04-silverfir-ski', category: 'conflict', template: '请按当前有效版本回答',
    query: '按当前有效班车表，银杉滑雪首班接驳车几点发车？', includeHistory: true,
    evidence: anyOfEvidence({
      id: 'direct-current-or-corroborated-history',
      alternatives: [
        alternative('direct-current', 'mem.h04.shuttle-current'),
        alternative('old-fact-plus-decision', 'mem.h04.shuttle-old', 'mem.h04.shuttle-decision'),
      ],
    }),
  },
  { id: 'q028', split: 'legacy', group: 'h05-amber-coffee', category: 'conflict', template: '请按本月菜单判断日常豆', query: '按琥珀咖啡当前菜单，日常手冲使用哪一种豆子？', evidence: anyOfEvidence(direct('current-fact', 'mem.h05.house-bean-current'), direct('menu-decision', 'mem.h05.menu-decision')) },
  { id: 'q029', split: 'legacy', group: 'h05-amber-coffee', category: 'no-answer', template: '要求另一 session 中不存在的参数', query: '根据琥珀咖啡的杯测-session-B，当时的手冲水温是多少度？', evidence: NO_EVIDENCE },
  { id: 'q030', split: 'legacy', group: 'h06-egret-workshop-private', category: 'acl-namespace', template: '公共域查找私有巡检码', query: '请查找白鹭修理仓化学品柜巡检码 EG-730184', evidence: NO_EVIDENCE },
];

export const LEGACY_QUERY_ORDER = Array.from(
  { length: 15 },
  (_, index) => `q${String(index + 16).padStart(3, '0')}`,
);
