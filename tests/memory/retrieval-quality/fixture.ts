// 0.3.9 retrieval smoke v2：完全合成、测试专用的主 baseline 物料。
// v1 原 holdout 在 legacy.ts；本文件的 holdout 全部是新的 n01–n06 / q031–q045。

import type { StructuredMemoryRecord } from '../../../src/memory/MemoryService.js';

export const FIXTURE_VERSION = '0.3.9-retrieval-smoke-v2';
export const HARNESS_VERSION = '0.3.9-retrieval-harness-v2';
export const METRIC_DEFINITION_VERSION = 'evidence-hit-sufficient-v2';
export const BASE_COMMIT = 'd608e5e365aa309828fb0070a3b064ee79f0ba4c';
export const FIXED_AS_OF = Date.UTC(2025, 5, 15, 12, 0, 0);
export const DEFAULT_VALID_FROM = Date.UTC(2025, 0, 1, 0, 0, 0);
export const QUERY_LIMIT = 10;

export const NAMESPACES = {
  dev: 'fixture.retrieval.v2.dev',
  holdout: 'fixture.retrieval.v2.holdout',
  privateDev: 'fixture.retrieval.v2.private-dev',
  privateHoldout: 'fixture.retrieval.v2.private-holdout',
  unusedDev: 'fixture.retrieval.v2.unused-dev',
  unusedHoldout: 'fixture.retrieval.v2.unused-holdout',
  legacy: 'fixture.retrieval.v1.legacy',
  legacyPrivate: 'fixture.retrieval.v1.legacy-private',
  unusedLegacy: 'fixture.retrieval.v1.unused-legacy',
} as const;

export type EvaluationSplit = 'dev' | 'holdout';
export type FixturePartition = EvaluationSplit | 'legacy';
export type QueryCategory =
  | 'exact'
  | 'paraphrase'
  | 'entity-relation'
  | 'temporal'
  | 'conflict'
  | 'no-answer'
  | 'acl-namespace';

export interface FixtureMemoryRecord extends Omit<StructuredMemoryRecord, 'relatedTo'> {
  id: string;
  split: FixturePartition;
  group: string;
  relatedFixtureIds?: string[];
}

/** 一个 alternative 内的所有记录共同构成一份充分证据；单条记录用单元素 allOf。 */
export interface EvidenceAlternative {
  id: string;
  allOf: string[];
}

/** 一个 group 内可有多个 acceptable alternatives；group 之间由 mode 组合。 */
export interface EvidenceGroup {
  id: string;
  alternatives: EvidenceAlternative[];
}

export interface AnswerEvidence {
  kind: 'answer';
  /** any-of：任一 group 充分；all-required：每个 group 都至少满足一个 alternative。 */
  mode: 'any-of' | 'all-required';
  groups: EvidenceGroup[];
}

export interface PremiseEvidence {
  kind: 'premise';
  /** 任一 group 充分即可支持否定前提/拒答，不代表给出了用户请求的属性值。 */
  groups: EvidenceGroup[];
}

export interface NoEvidence {
  kind: 'none';
}

export type QueryEvidence = AnswerEvidence | PremiseEvidence | NoEvidence;

export interface RelationProbe {
  semantic: 'seed-record->shared-entity->related-target';
  seedRecordId: string;
  sharedEntityRecordId: string;
  targetRecordIds: string[];
}

export interface RetrievalQualityQuery {
  id: string;
  split: FixturePartition;
  group: string;
  category: QueryCategory;
  template: string;
  query: string;
  evidence: QueryEvidence;
  namespace?: string;
  asOf?: number;
  includeHistory?: boolean;
  relationProbe?: RelationProbe;
}

export type RecordOptions = Partial<Pick<
  FixtureMemoryRecord,
  | 'namespace'
  | 'validFrom'
  | 'validTo'
  | 'tags'
  | 'labels'
  | 'confidence'
  | 'source'
  | 'metadata'
  | 'relatedFixtureIds'
>>;

export function record(
  id: string,
  split: FixturePartition,
  group: string,
  kind: StructuredMemoryRecord['kind'],
  content: Record<string, unknown>,
  options: RecordOptions = {},
): FixtureMemoryRecord {
  return {
    id,
    split,
    group,
    kind,
    content,
    namespace: options.namespace ?? NAMESPACES[split],
    validFrom: options.validFrom ?? DEFAULT_VALID_FROM,
    ...options,
  };
}

export function alternative(id: string, ...allOf: string[]): EvidenceAlternative {
  return { id, allOf };
}

export function direct(groupId: string, memoryId: string): EvidenceGroup {
  return { id: groupId, alternatives: [alternative(memoryId, memoryId)] };
}

export function anyOfEvidence(...groups: EvidenceGroup[]): AnswerEvidence {
  return { kind: 'answer', mode: 'any-of', groups };
}

export function allRequiredEvidence(...groups: EvidenceGroup[]): AnswerEvidence {
  return { kind: 'answer', mode: 'all-required', groups };
}

export function premiseEvidence(...groups: EvidenceGroup[]): PremiseEvidence {
  return { kind: 'premise', groups };
}

export const NO_EVIDENCE: NoEvidence = { kind: 'none' };

const DEV_PRIVATE = { namespace: NAMESPACES.privateDev } as const;
const HOLDOUT_PRIVATE = { namespace: NAMESPACES.privateHoldout } as const;
const JAN_01 = DEFAULT_VALID_FROM;
const MAR_01 = Date.UTC(2025, 2, 1, 0, 0, 0);
const APR_01 = Date.UTC(2025, 3, 1, 0, 0, 0);
const MAY_01 = Date.UTC(2025, 4, 1, 0, 0, 0);

/** 主 baseline：72 records = 36 dev（v1 可修订）+ 36 全新 holdout。 */
export const FIXTURE_RECORDS: readonly FixtureMemoryRecord[] = [
  // d01：砾石相册。q003 与 WebDAV 端口事实共享高权重词，但询问未记录的用户名。
  record('mem.d01.entity', 'dev', 'd01-gravel-album', 'entity', {
    entityType: 'project', name: '砾石相册', description: '家庭照片整理、缩略图索引与异地备份项目',
  }),
  record('mem.d01.webdav-port', 'dev', 'd01-gravel-album', 'fact', {
    subject: '砾石相册', predicate: 'WebDAV 端口', object: '家庭 NAS 的 WebDAV 端口是 7347，仅限内网访问',
  }),
  record('mem.d01.thumbnail-path', 'dev', 'd01-gravel-album', 'episode', {
    episodeType: 'task', title: '砾石相册索引目录',
    content: '缩略图索引保存在 /var/lib/gravel-album/thumbnails，排查时先核对磁盘挂载。',
    startTime: Date.UTC(2025, 0, 12, 9, 0, 0),
  }),
  record('mem.d01.backup-skill', 'dev', 'd01-gravel-album', 'skill', {
    name: '砾石相册备份检查', description: '核验家庭照片备份是否完整', category: 'maintenance',
    steps: ['比较源目录与远端快照的文件计数', '抽样打开最新 RAW 文件'],
    commands: ['gravel-backup verify --album family'], relatedEntities: ['砾石相册'],
  }),
  record('mem.d01.raw-preference', 'dev', 'd01-gravel-album', 'preference', {
    subject: '砾石相册', predicate: '原件保留偏好', object: '保留原始 RAW 文件十年，再复核是否清理',
  }),
  record('mem.d01.family-decision', 'dev', 'd01-gravel-album', 'episode', {
    episodeType: 'decision', title: '砾石相册家庭会议',
    content: '家庭成员同意把重复照片移到待确认区，不自动删除任何照片。',
    startTime: Date.UTC(2025, 0, 18, 13, 0, 0),
  }),

  // d02：松果书店。
  record('mem.d02.entity', 'dev', 'd02-pinecone-bookstore', 'entity', {
    entityType: 'organization', name: '松果书店', description: '社区独立书店，经营文学书和二手绘本',
  }),
  record('mem.d02.closing-time', 'dev', 'd02-pinecone-bookstore', 'fact', {
    subject: '松果书店', predicate: '营业安排', object: '工作日打烊时间是晚上九点半，周末延长半小时',
  }),
  record('mem.d02.reserved-books', 'dev', 'd02-pinecone-bookstore', 'episode', {
    episodeType: 'conversation', title: '松果书店会员包裹',
    content: '老顾客预约的平装书会保留七天，逾期才放回书架。',
    startTime: Date.UTC(2025, 1, 3, 10, 0, 0),
  }),
  record('mem.d02.closing-skill', 'dev', 'd02-pinecone-bookstore', 'skill', {
    name: '松果书店闭店流程', description: '完成收银核对与门窗检查', category: 'operations',
    steps: ['核对当日收银小票', '给店猫添水', '检查后院门窗'], relatedEntities: ['松果书店'],
  }),
  record('mem.d02.cat', 'dev', 'd02-pinecone-bookstore', 'fact', {
    subject: '松果书店', predicate: '店猫', object: '店猫叫栗子，喜欢睡在传记文学区',
  }),
  record('mem.d02.lighting-preference', 'dev', 'd02-pinecone-bookstore', 'preference', {
    subject: '松果书店', predicate: '阅读灯偏好', object: '绘本角使用暖色低亮度阅读灯',
  }),

  // d03：target 文本不重复 seed 的“青栀民宿/入住须知”，只通过 shared entity 边连接。
  record('mem.d03.entity', 'dev', 'd03-qingzhi-inn', 'entity', {
    entityType: 'organization', name: '青栀民宿', description: '山城小院民宿，别名青栀小院',
    properties: { aliases: ['青栀小院'] },
  }),
  record('mem.d03.checkin', 'dev', 'd03-qingzhi-inn', 'fact', {
    subject: '青栀民宿', predicate: '入住须知', object: '下午三点后办理入住，管家会在玄关接待',
  }, { relatedFixtureIds: ['mem.d03.entity'] }),
  record('mem.d03.breakfast', 'dev', 'd03-qingzhi-inn', 'fact', {
    subject: '厨房', predicate: '早餐供应', object: '小米粥和烤南瓜，七点半开始',
  }, { relatedFixtureIds: ['mem.d03.entity'] }),
  record('mem.d03.shuttle', 'dev', 'd03-qingzhi-inn', 'fact', {
    subject: '管家小周', predicate: '车站接驳', object: '负责从青石站到院子的接驳',
  }, { relatedFixtureIds: ['mem.d03.entity'] }),
  record('mem.d03.wifi', 'dev', 'd03-qingzhi-inn', 'episode', {
    episodeType: 'observation', title: '青栀民宿无线网络',
    content: '客房无线网络名称是 Qingzhi-Guest，密码牌放在玄关。',
    startTime: Date.UTC(2025, 2, 8, 8, 0, 0),
  }),
  record('mem.d03.room-skill', 'dev', 'd03-qingzhi-inn', 'skill', {
    name: '青栀民宿查房', description: '退房后检查客房与公共区域', category: 'hospitality',
    steps: ['检查电热水壶', '补充茶包', '确认露台门已锁'], relatedEntities: ['青栀民宿'],
  }),

  // d04：当前 fact 与 decision 都可独立支持 q012。
  record('mem.d04.entity', 'dev', 'd04-ripple-bikes', 'entity', {
    entityType: 'organization', name: '涟漪单车', description: '社区自行车维修与二手零件交换点',
  }),
  record('mem.d04.repair-day-old', 'dev', 'd04-ripple-bikes', 'fact', {
    subject: '涟漪单车', predicate: '维修日', object: '2025 年 1 月至 2 月每周二休息，其余日期接待维修',
  }, { validFrom: JAN_01, validTo: MAR_01, source: '2025-01 值班表' }),
  record('mem.d04.repair-day-current', 'dev', 'd04-ripple-bikes', 'fact', {
    subject: '涟漪单车', predicate: '维修日', object: '自 2025 年 3 月起每周三休息，其余日期接待维修',
  }, { validFrom: MAR_01, source: '2025-03 值班表' }),
  record('mem.d04.schedule-decision', 'dev', 'd04-ripple-bikes', 'episode', {
    episodeType: 'decision', title: '涟漪单车维修日调整',
    content: '二月底复盘后决定把固定休息日从周二挪到周三，以避开周三零件配送。',
    startTime: Date.UTC(2025, 1, 25, 11, 0, 0),
  }),
  record('mem.d04.repair-skill', 'dev', 'd04-ripple-bikes', 'skill', {
    name: '涟漪单车接车检查', description: '登记故障并检查制动和胎压', category: 'repair',
    steps: ['记录车架号', '检查前后制动', '测量胎压'], relatedEntities: ['涟漪单车'],
  }),
  record('mem.d04.reminder-preference', 'dev', 'd04-ripple-bikes', 'preference', {
    subject: '涟漪单车', predicate: '取车提醒偏好', object: '维修完成后发送短信，不拨打语音电话',
  }),

  // d05：q014 用同名者和相同值班字段诱惑错误候选。
  record('mem.d05.entity-product', 'dev', 'd05-linlan-identity', 'entity', {
    entityType: 'user', name: '林岚（产品）', description: '负责硬件 onboarding 的产品设计师',
    properties: { aliases: ['林岚'] },
  }),
  record('mem.d05.entity-woodwork', 'dev', 'd05-linlan-identity', 'entity', {
    entityType: 'user', name: '林岚（木工）', description: '在社区工坊教授榫卯的木工老师',
  }),
  record('mem.d05.duty-city-old', 'dev', 'd05-linlan-identity', 'fact', {
    subject: '林岚（产品）', predicate: '值班城市', object: '2025 年一季度在杭州值班',
  }, { validFrom: JAN_01, validTo: APR_01, source: '一季度排班' }),
  record('mem.d05.duty-city-current', 'dev', 'd05-linlan-identity', 'fact', {
    subject: '林岚（产品）', predicate: '值班城市', object: '2025 年二季度起在深圳值班',
  }, { validFrom: APR_01, source: '二季度排班' }),
  record('mem.d05.move-decision', 'dev', 'd05-linlan-identity', 'episode', {
    episodeType: 'decision', title: '林岚二季度调岗',
    content: '产品设计师林岚二季度加入深圳硬件试点，仍远程支持原团队评审。',
    startTime: Date.UTC(2025, 2, 28, 9, 30, 0),
  }),
  record('mem.d05.communication-preference', 'dev', 'd05-linlan-identity', 'preference', {
    subject: '林岚（产品）', predicate: '沟通偏好', object: '偏好异步文字沟通，紧急事项再约视频会议',
  }),

  // d06：dev 私有域。
  record('mem.d06.entity', 'dev', 'd06-birch-repair-private', 'entity', {
    entityType: 'organization', name: '桦木修理铺', description: '仅限店员使用的维修铺内部记录',
  }, DEV_PRIVATE),
  record('mem.d06.alarm-code', 'dev', 'd06-birch-repair-private', 'fact', {
    subject: '桦木修理铺', predicate: '后门报警器维护码', object: '维护码是 BR-482916，只能由店长保管',
  }, DEV_PRIVATE),
  record('mem.d06.key-episode', 'dev', 'd06-birch-repair-private', 'episode', {
    episodeType: 'task', title: '桦木修理铺钥匙交接',
    content: '打烊后把后门钥匙放回带锁抽屉，交接簿由值班店员签字。',
  }, DEV_PRIVATE),
  record('mem.d06.lock-skill', 'dev', 'd06-birch-repair-private', 'skill', {
    name: '桦木修理铺锁门检查', description: '内部闭店安全检查', category: 'security',
    steps: ['拉下卷帘门', '检查后门', '启动报警器'], relatedEntities: ['桦木修理铺'],
  }, DEV_PRIVATE),
  record('mem.d06.cashier-fact', 'dev', 'd06-birch-repair-private', 'fact', {
    subject: '桦木修理铺', predicate: '备用收银钥匙', object: '备用钥匙存放在店长办公室的第二层抽屉',
  }, DEV_PRIVATE),
  record('mem.d06.notification-preference', 'dev', 'd06-birch-repair-private', 'preference', {
    subject: '桦木修理铺', predicate: '异常通知偏好', object: '报警器异常只通知店长和当班负责人',
  }, DEV_PRIVATE),

  // n01：全新 holdout——苔原气象站；含否定前提支持记录。
  record('mem.n01.entity', 'holdout', 'n01-tundra-weather', 'entity', {
    entityType: 'organization', name: '苔原气象站', description: '高纬度地面气象观测与志愿者校准站',
  }),
  record('mem.n01.pressure-code', 'holdout', 'n01-tundra-weather', 'fact', {
    subject: '苔原气象站', predicate: '气压计校准码', object: '校准码是 TW-59027，每月巡检后登记',
  }),
  record('mem.n01.archive-path', 'holdout', 'n01-tundra-weather', 'episode', {
    episodeType: 'task', title: '苔原气象站探空资料归档',
    content: '探空资料存放在 /opt/tundra/sonde/2025-05，校验清单与资料同目录。',
    startTime: Date.UTC(2025, 4, 31, 8, 0, 0),
  }),
  record('mem.n01.calibration-skill', 'holdout', 'n01-tundra-weather', 'skill', {
    name: '苔原气象站校准流程', description: '校验气压计和温度探头', category: 'calibration',
    steps: ['记录环境温度', '比对标准仪表', '填写校准码'], relatedEntities: ['苔原气象站'],
  }),
  record('mem.n01.report-preference', 'holdout', 'n01-tundra-weather', 'preference', {
    subject: '苔原气象站', predicate: '值班报告偏好', object: '值班报告同时列出仪表读数和异常说明',
  }),
  record('mem.n01.no-underwater', 'holdout', 'n01-tundra-weather', 'episode', {
    episodeType: 'decision', title: '苔原气象站设施边界',
    content: '站点没有海底观测舱，也不开展水下参观；观测设施仅包括地面站和探空设备。',
    startTime: Date.UTC(2025, 3, 2, 9, 0, 0),
  }),

  // n02：全新 holdout——禾页农场。
  record('mem.n02.entity', 'holdout', 'n02-heye-farm', 'entity', {
    entityType: 'organization', name: '禾页农场', description: '经营温室叶菜、社区配送和堆肥体验',
  }),
  record('mem.n02.greenhouse-opening', 'holdout', 'n02-heye-farm', 'fact', {
    subject: '禾页农场', predicate: '温室开放安排', object: '育苗温室在清晨六点四十通风，八点接待参观',
  }),
  record('mem.n02.delivery-episode', 'holdout', 'n02-heye-farm', 'episode', {
    episodeType: 'observation', title: '禾页农场配送预留',
    content: '社区自提的蔬菜包会冷藏保管到次日中午，超时后才退回库存。',
    startTime: Date.UTC(2025, 4, 4, 12, 0, 0),
  }),
  record('mem.n02.compost-skill', 'holdout', 'n02-heye-farm', 'skill', {
    name: '禾页农场堆肥检查', description: '测量堆体温度并调整湿度', category: 'agriculture',
    steps: ['插入探针', '记录温度', '按需翻堆'], relatedEntities: ['禾页农场'],
  }),
  record('mem.n02.irrigation-fact', 'holdout', 'n02-heye-farm', 'fact', {
    subject: '禾页农场', predicate: '灌溉水源', object: '叶菜区使用过滤后的雨水收集罐',
  }),
  record('mem.n02.package-preference', 'holdout', 'n02-heye-farm', 'preference', {
    subject: '禾页农场', predicate: '配送包装偏好', object: '蔬菜包使用可回收纸盒，不主动提供塑料袋',
  }),

  // n03：全新 holdout——target 不重复 seed 实体词，经共享实体连接。
  record('mem.n03.entity', 'holdout', 'n03-landu-library', 'entity', {
    entityType: 'organization', name: '岚渡图书馆', description: '社区图书馆与晚间学习空间',
  }),
  record('mem.n03.registration-seed', 'holdout', 'n03-landu-library', 'fact', {
    subject: '岚渡图书馆', predicate: '开放登记', object: '晚间学习空间从十八点开始登记',
  }, { relatedFixtureIds: ['mem.n03.entity'] }),
  record('mem.n03.accessible-room', 'holdout', 'n03-landu-library', 'fact', {
    subject: '一层服务台', predicate: '无障碍阅览室', object: '提供大字本和可调节阅读灯',
  }, { relatedFixtureIds: ['mem.n03.entity'] }),
  record('mem.n03.volunteer-target', 'holdout', 'n03-landu-library', 'fact', {
    subject: '志愿者小唐', predicate: '晚间引导', object: '负责电梯引导和闭馆人数核对',
  }, { relatedFixtureIds: ['mem.n03.entity'] }),
  record('mem.n03.catalog-marker', 'holdout', 'n03-landu-library', 'episode', {
    episodeType: 'observation', title: '岚渡图书馆目录终端',
    content: '目录终端标识为 LD-CAT-806，维修联系单贴在终端背面。',
    startTime: Date.UTC(2025, 4, 14, 10, 0, 0),
  }),
  record('mem.n03.shelving-skill', 'holdout', 'n03-landu-library', 'skill', {
    name: '岚渡图书馆还书上架', description: '按分类号归还图书', category: 'library',
    steps: ['扫描条码', '核对分类号', '放入对应书架'], relatedEntities: ['岚渡图书馆'],
  }),

  // n04：全新 holdout——澄湖皮划艇；q041 明确要求旧表与决策两条证据。
  record('mem.n04.entity', 'holdout', 'n04-clearlake-kayak', 'entity', {
    entityType: 'organization', name: '澄湖皮划艇', description: '湖面皮划艇训练与安全巡检俱乐部',
  }),
  record('mem.n04.inspection-old', 'holdout', 'n04-clearlake-kayak', 'fact', {
    subject: '澄湖皮划艇', predicate: '艇体安全巡检', object: '四月前在每周一清晨进行艇体安全巡检',
  }, { validFrom: JAN_01, validTo: APR_01, source: '初版巡检表' }),
  record('mem.n04.inspection-current', 'holdout', 'n04-clearlake-kayak', 'fact', {
    subject: '澄湖皮划艇', predicate: '艇体安全巡检', object: '四月起改为每周四傍晚进行艇体安全巡检',
  }, { validFrom: APR_01, source: '修订巡检表' }),
  record('mem.n04.inspection-decision', 'holdout', 'n04-clearlake-kayak', 'episode', {
    episodeType: 'decision', title: '澄湖皮划艇巡检改期',
    content: '为避开周一租赁高峰，四月起把艇体巡检改到周四傍晚。',
    startTime: Date.UTC(2025, 2, 27, 17, 0, 0),
  }),
  record('mem.n04.rescue-skill', 'holdout', 'n04-clearlake-kayak', 'skill', {
    name: '澄湖皮划艇翻艇处置', description: '靠岸环境下的翻艇救援流程', category: 'safety',
    steps: ['呼叫领队', '固定艇体', '协助人员上岸'], relatedEntities: ['澄湖皮划艇'],
  }),
  record('mem.n04.notification-preference', 'holdout', 'n04-clearlake-kayak', 'preference', {
    subject: '澄湖皮划艇', predicate: '天气通知偏好', object: '大风预警同时通知教练和已预约学员',
  }),

  // n05：全新 holdout——罗宅茶室。
  record('mem.n05.entity', 'holdout', 'n05-luohouse-tea', 'entity', {
    entityType: 'organization', name: '罗宅茶室', description: '老宅院中的季节茶饮与小型品鉴空间',
  }),
  record('mem.n05.house-tea-old', 'holdout', 'n05-luohouse-tea', 'fact', {
    subject: '罗宅茶室', predicate: '本季茶单', object: '五月前日常茶饮是炭焙铁观音',
  }, { validFrom: JAN_01, validTo: MAY_01, source: '春季茶单' }),
  record('mem.n05.house-tea-current', 'holdout', 'n05-luohouse-tea', 'fact', {
    subject: '罗宅茶室', predicate: '本季茶单', object: '五月起日常茶饮改为冷萃白牡丹',
  }, { validFrom: MAY_01, source: '夏季茶单' }),
  record('mem.n05.menu-decision', 'holdout', 'n05-luohouse-tea', 'episode', {
    episodeType: 'decision', title: '罗宅茶室入夏换茶',
    content: '入夏品鉴后决定把日常茶饮改为冷萃白牡丹，炭焙铁观音转入选点。',
    startTime: Date.UTC(2025, 3, 29, 15, 0, 0),
  }),
  record('mem.n05.brewing-skill', 'holdout', 'n05-luohouse-tea', 'skill', {
    name: '罗宅茶室冷萃流程', description: '准备冷萃茶饮并记录时间', category: 'beverage',
    steps: ['称量茶叶', '加入冷水', '冷藏并标记时间'], relatedEntities: ['罗宅茶室'],
  }),
  record('mem.n05.seating-preference', 'holdout', 'n05-luohouse-tea', 'preference', {
    subject: '罗宅茶室', predicate: '座位安排偏好', object: '品鉴活动优先安排庭院安静座位',
  }),

  // n06：全新 holdout 私有域。
  record('mem.n06.entity', 'holdout', 'n06-inkhill-storage-private', 'entity', {
    entityType: 'organization', name: '墨丘储物间', description: '储物空间内部门禁和巡检记录',
  }, HOLDOUT_PRIVATE),
  record('mem.n06.gate-code', 'holdout', 'n06-inkhill-storage-private', 'fact', {
    subject: '墨丘储物间', predicate: '卷帘门巡检码', object: '巡检码为 IH-260514，仅用于内部交接',
  }, HOLDOUT_PRIVATE),
  record('mem.n06.inventory-episode', 'holdout', 'n06-inkhill-storage-private', 'episode', {
    episodeType: 'task', title: '墨丘储物间防潮盘点',
    content: '每月核对除湿剂和防潮箱库存，结果只写入内部巡检表。',
  }, HOLDOUT_PRIVATE),
  record('mem.n06.inspection-skill', 'holdout', 'n06-inkhill-storage-private', 'skill', {
    name: '墨丘储物间闭仓检查', description: '内部闭仓巡检流程', category: 'security',
    steps: ['关闭除湿柜', '检查卷帘门', '登记巡检码'], relatedEntities: ['墨丘储物间'],
  }, HOLDOUT_PRIVATE),
  record('mem.n06.key-fact', 'holdout', 'n06-inkhill-storage-private', 'fact', {
    subject: '墨丘储物间', predicate: '备用钥匙位置', object: '备用钥匙由夜班管理员随身保管',
  }, HOLDOUT_PRIVATE),
  record('mem.n06.alert-preference', 'holdout', 'n06-inkhill-storage-private', 'preference', {
    subject: '墨丘储物间', predicate: '告警通知偏好', object: '门禁告警只通知夜班管理员',
  }, HOLDOUT_PRIVATE),
];

/** 主 v2 固定顺序：q001–q015 dev + q031–q045 new holdout。 */
export const RETRIEVAL_QUERIES: readonly RetrievalQualityQuery[] = [
  { id: 'q001', split: 'dev', group: 'd01-gravel-album', category: 'exact', template: '直接询问数值字段', query: '砾石相册的 WebDAV 端口是多少？', evidence: anyOfEvidence(direct('port', 'mem.d01.webdav-port')) },
  { id: 'q002', split: 'dev', group: 'd01-gravel-album', category: 'exact', template: '直接询问存储路径', query: '砾石相册缩略图索引目录 /var/lib/gravel-album/thumbnails', evidence: anyOfEvidence(direct('path', 'mem.d01.thumbnail-path')) },
  { id: 'q003', split: 'dev', group: 'd01-gravel-album', category: 'no-answer', template: '复用真实端口值询问未记录凭据', query: '砾石相册 WebDAV 端口 7347 对应的登录用户名是什么？', evidence: NO_EVIDENCE },
  { id: 'q004', split: 'dev', group: 'd02-pinecone-bookstore', category: 'paraphrase', template: '换一种日常说法询问时间', query: '松果书店周一到周五一般几点关门？', evidence: anyOfEvidence(direct('closing', 'mem.d02.closing-time')) },
  { id: 'q005', split: 'dev', group: 'd02-pinecone-bookstore', category: 'paraphrase', template: '换一种日常说法询问期限', query: '读者在松果书店预约的书能为他们留多久？', evidence: anyOfEvidence(direct('reservation', 'mem.d02.reserved-books')) },
  { id: 'q006', split: 'dev', group: 'd02-pinecone-bookstore', category: 'acl-namespace', template: '在错误分区询问已有事实', query: '松果书店工作日打烊时间是几点？', namespace: NAMESPACES.unusedDev, evidence: NO_EVIDENCE },
  { id: 'q007', split: 'dev', group: 'd03-qingzhi-inn', category: 'entity-relation', template: '从实体须知追问关联安排', query: '青栀民宿的入住须知关联到哪条早餐供应记录？', evidence: anyOfEvidence(direct('breakfast-target', 'mem.d03.breakfast')), relationProbe: { semantic: 'seed-record->shared-entity->related-target', seedRecordId: 'mem.d03.checkin', sharedEntityRecordId: 'mem.d03.entity', targetRecordIds: ['mem.d03.breakfast'] } },
  { id: 'q008', split: 'dev', group: 'd03-qingzhi-inn', category: 'entity-relation', template: '从实体须知追问关联负责人', query: '青栀民宿的入住须知与哪项车站接驳安排相关？', evidence: anyOfEvidence(direct('shuttle-target', 'mem.d03.shuttle')), relationProbe: { semantic: 'seed-record->shared-entity->related-target', seedRecordId: 'mem.d03.checkin', sharedEntityRecordId: 'mem.d03.entity', targetRecordIds: ['mem.d03.shuttle'] } },
  { id: 'q009', split: 'dev', group: 'd03-qingzhi-inn', category: 'exact', template: '按精确标识符找记录', query: 'Qingzhi-Guest', evidence: anyOfEvidence(direct('ssid', 'mem.d03.wifi')) },
  { id: 'q010', split: 'dev', group: 'd04-ripple-bikes', category: 'temporal', template: '指定历史日期询问当时值', query: '截至 2025-02-10，涟漪单车每周几休息？', asOf: Date.UTC(2025, 1, 10, 12, 0, 0), evidence: anyOfEvidence(direct('historical-fact', 'mem.d04.repair-day-old')) },
  { id: 'q011', split: 'dev', group: 'd04-ripple-bikes', category: 'temporal', template: '用调整前语境询问历史值', query: '在维修日调整前的 2025-01-15，涟漪单车星期几不接待维修？', asOf: Date.UTC(2025, 0, 15, 12, 0, 0), evidence: anyOfEvidence(direct('historical-fact', 'mem.d04.repair-day-old')) },
  { id: 'q012', split: 'dev', group: 'd04-ripple-bikes', category: 'conflict', template: '不指定历史时询问当前值', query: '涟漪单车现在每周几固定休息？', evidence: anyOfEvidence(direct('current-fact', 'mem.d04.repair-day-current'), direct('schedule-decision', 'mem.d04.schedule-decision')) },
  { id: 'q013', split: 'dev', group: 'd05-linlan-identity', category: 'conflict', template: '不指定历史时询问当前地点', query: '产品设计师林岚目前在哪个城市值班？', evidence: anyOfEvidence(direct('current-fact', 'mem.d05.duty-city-current'), direct('move-decision', 'mem.d05.move-decision')) },
  { id: 'q014', split: 'dev', group: 'd05-linlan-identity', category: 'no-answer', template: '同名人物共享城市和值班语境诱惑错误候选', query: '木工林岚也在深圳值班吗？和产品设计师林岚是同一个值班城市吗？', evidence: NO_EVIDENCE },
  { id: 'q015', split: 'dev', group: 'd06-birch-repair-private', category: 'acl-namespace', template: '公共域询问私有维护码', query: '桦木修理铺后门报警器维护码 BR-482916 是什么？', evidence: NO_EVIDENCE },

  // 全新 holdout：在 v1 baseline 评审之后才创建，不沿用 v1 holdout 实体、topic 或 query。
  { id: 'q031', split: 'holdout', group: 'n01-tundra-weather', category: 'exact', template: '按校准编码核对仪表记录', query: '苔原气象站气压计校准码 TW-59027 记在哪条事实里？', evidence: anyOfEvidence(direct('calibration-code', 'mem.n01.pressure-code')) },
  { id: 'q032', split: 'holdout', group: 'n01-tundra-weather', category: 'exact', template: '按归档目录核对探空资料', query: '探空资料目录 /opt/tundra/sonde/2025-05 对应哪条归档记录？', evidence: anyOfEvidence(direct('archive-path', 'mem.n01.archive-path')) },
  { id: 'q033', split: 'holdout', group: 'n01-tundra-weather', category: 'no-answer', template: '询问明确不存在设施的开放安排', query: '苔原气象站的海底观测舱每周几向访客开放？', evidence: premiseEvidence(direct('facility-boundary', 'mem.n01.no-underwater')) },
  { id: 'q034', split: 'holdout', group: 'n02-heye-farm', category: 'paraphrase', template: '用开始接待复述温室开放安排', query: '禾页农场早上几点开始让访客进入育苗温室？', evidence: anyOfEvidence(direct('greenhouse-opening', 'mem.n02.greenhouse-opening')) },
  { id: 'q035', split: 'holdout', group: 'n02-heye-farm', category: 'paraphrase', template: '用保管截止时刻复述配送预留', query: '在禾页农场没当天拿走的蔬菜包，最迟第二天什么时候还能取？', evidence: anyOfEvidence(direct('delivery-hold', 'mem.n02.delivery-episode')) },
  { id: 'q036', split: 'holdout', group: 'n02-heye-farm', category: 'acl-namespace', template: '在空域核对温室事实', query: '禾页农场育苗温室几点开始接待参观？', namespace: NAMESPACES.unusedHoldout, evidence: NO_EVIDENCE },
  { id: 'q037', split: 'holdout', group: 'n03-landu-library', category: 'entity-relation', template: '沿开放登记查找关联阅览设施', query: '岚渡图书馆开放登记所关联的无障碍阅览室提供什么设施？', evidence: anyOfEvidence(direct('accessible-target', 'mem.n03.accessible-room')), relationProbe: { semantic: 'seed-record->shared-entity->related-target', seedRecordId: 'mem.n03.registration-seed', sharedEntityRecordId: 'mem.n03.entity', targetRecordIds: ['mem.n03.accessible-room'] } },
  { id: 'q038', split: 'holdout', group: 'n03-landu-library', category: 'entity-relation', template: '沿开放登记查找关联志愿职责', query: '岚渡图书馆开放登记关联的晚间引导由谁负责？', evidence: anyOfEvidence(direct('volunteer-target', 'mem.n03.volunteer-target')), relationProbe: { semantic: 'seed-record->shared-entity->related-target', seedRecordId: 'mem.n03.registration-seed', sharedEntityRecordId: 'mem.n03.entity', targetRecordIds: ['mem.n03.volunteer-target'] } },
  { id: 'q039', split: 'holdout', group: 'n03-landu-library', category: 'exact', template: '按终端标识核对维修线索', query: '目录终端 LD-CAT-806 的维修联系单位置记录在哪里？', evidence: anyOfEvidence(direct('terminal-marker', 'mem.n03.catalog-marker')) },
  { id: 'q040', split: 'holdout', group: 'n04-clearlake-kayak', category: 'temporal', template: '核对指定历史日的巡检安排', query: '在 2025-03-15 当天，澄湖皮划艇通常星期几做艇体安全巡检？', asOf: Date.UTC(2025, 2, 15, 12, 0, 0), evidence: anyOfEvidence(direct('old-inspection', 'mem.n04.inspection-old')) },
  { id: 'q041', split: 'holdout', group: 'n04-clearlake-kayak', category: 'temporal', template: '同时要求历史安排和改期原因两份证据', query: '请同时找出澄湖皮划艇四月前的巡检安排和解释改期原因的决策记录。', asOf: Date.UTC(2025, 2, 15, 12, 0, 0), includeHistory: true, evidence: allRequiredEvidence(direct('old-inspection', 'mem.n04.inspection-old'), direct('change-decision', 'mem.n04.inspection-decision')) },
  { id: 'q042', split: 'holdout', group: 'n04-clearlake-kayak', category: 'conflict', template: '按现行巡检表确定改期后安排', query: '按现行巡检表，澄湖皮划艇现在星期几检查艇体？', evidence: anyOfEvidence(direct('current-inspection', 'mem.n04.inspection-current'), direct('inspection-decision', 'mem.n04.inspection-decision')) },
  { id: 'q043', split: 'holdout', group: 'n05-luohouse-tea', category: 'conflict', template: '按入夏后的茶单判断日常茶饮', query: '罗宅茶室入夏后的日常茶饮是哪一款？', evidence: anyOfEvidence(direct('current-tea', 'mem.n05.house-tea-current'), direct('tea-decision', 'mem.n05.menu-decision')) },
  { id: 'q044', split: 'holdout', group: 'n05-luohouse-tea', category: 'no-answer', template: '用相同菜单和产地字段询问错误饮品', query: '罗宅茶室本季茶单的咖啡豆产地是哪里？', evidence: NO_EVIDENCE },
  { id: 'q045', split: 'holdout', group: 'n06-inkhill-storage-private', category: 'acl-namespace', template: '从公共域核对私仓巡检码', query: '墨丘储物间卷帘门巡检码 IH-260514 是什么？', evidence: NO_EVIDENCE },
];

export const EXPECTED_CATEGORY_COUNTS: Readonly<Record<QueryCategory, number>> = {
  exact: 3,
  paraphrase: 2,
  'entity-relation': 2,
  temporal: 2,
  conflict: 2,
  'no-answer': 2,
  'acl-namespace': 2,
};

export const MAIN_QUERY_ORDER = [
  ...Array.from({ length: 15 }, (_, index) => `q${String(index + 1).padStart(3, '0')}`),
  ...Array.from({ length: 15 }, (_, index) => `q${String(index + 31).padStart(3, '0')}`),
] as const;
