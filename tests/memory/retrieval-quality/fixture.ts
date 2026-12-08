// 0.3.9 检索质量 smoke：完全合成、测试专用的固定物料。
//
// 防泄题边界：
// - id/split/group/expectedMemoryIds 只供离线 evaluator 使用；
// - loader 写入 MemoryService 前会移除这些字段；
// - 不读取 MemoryArena、benchmark answer 或 task ID，也不包含按任务分支的逻辑。

import type { StructuredMemoryRecord } from '../../../src/memory/MemoryService.js';

export const FIXTURE_VERSION = '0.3.9-retrieval-smoke-v1';
export const FIXED_AS_OF = Date.UTC(2025, 5, 15, 12, 0, 0);
export const DEFAULT_VALID_FROM = Date.UTC(2025, 0, 1, 0, 0, 0);
export const QUERY_LIMIT = 10;

export const NAMESPACES = {
  dev: 'fixture.retrieval.dev',
  holdout: 'fixture.retrieval.holdout',
  private: 'fixture.retrieval.private',
  unusedDev: 'fixture.retrieval.unused-dev',
  unusedHoldout: 'fixture.retrieval.unused-holdout',
} as const;

export type EvaluationSplit = 'dev' | 'holdout';
export type QueryCategory =
  | 'exact'
  | 'paraphrase'
  | 'entity-relation'
  | 'temporal'
  | 'conflict'
  | 'no-answer'
  | 'acl-namespace';

export interface FixtureMemoryRecord extends Omit<StructuredMemoryRecord, 'relatedTo'> {
  /** 稳定的测试本地 ID；不是传入产品运行时的节点 ID。 */
  id: string;
  split: EvaluationSplit;
  group: string;
  /** 正常图关系的测试本地目标，加载时映射成真实节点 ID。 */
  relatedFixtureIds?: string[];
}

export interface RetrievalQualityQuery {
  id: string;
  split: EvaluationSplit;
  group: string;
  category: QueryCategory;
  /** 查询句式族；同一 template 不得跨 split。 */
  template: string;
  query: string;
  /** 预注册的稳定 fixture memory IDs；不是运行后才标注的结果。 */
  expectedMemoryIds: string[];
  /** 缺省为该 split 的公共 namespace；负例可显式指定错误/受限域。 */
  namespace?: string;
  asOf?: number;
  includeHistory?: boolean;
}

type RecordOptions = Partial<Pick<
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

function record(
  id: string,
  split: EvaluationSplit,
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

const PRIVATE = { namespace: NAMESPACES.private } as const;
const JAN_01 = DEFAULT_VALID_FROM;
const FEB_15 = Date.UTC(2025, 1, 15, 0, 0, 0);
const MAR_01 = Date.UTC(2025, 2, 1, 0, 0, 0);
const APR_01 = Date.UTC(2025, 3, 1, 0, 0, 0);
const MAY_01 = Date.UTC(2025, 4, 1, 0, 0, 0);

/**
 * 72 条固定 records：12 个互异主题组，每组 6 条。
 * d01–d06 属于 dev；h01–h06 属于 holdout；d06/h06 仅用于受限域负例。
 */
export const FIXTURE_RECORDS: readonly FixtureMemoryRecord[] = [
  // d01：砾石相册（exact ×2、已知实体未知属性）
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

  // d02：松果书店（paraphrase ×2、错误 namespace）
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

  // d03：青栀民宿（entity relation ×2、exact ×1）
  record('mem.d03.entity', 'dev', 'd03-qingzhi-inn', 'entity', {
    entityType: 'organization', name: '青栀民宿', description: '山城小院民宿，别名青栀小院',
    properties: { aliases: ['青栀小院'] },
  }),
  record('mem.d03.checkin', 'dev', 'd03-qingzhi-inn', 'fact', {
    subject: '青栀民宿', predicate: '入住须知', object: '下午三点后办理入住，管家会在玄关接待',
  }, { relatedFixtureIds: ['mem.d03.entity'] }),
  record('mem.d03.breakfast', 'dev', 'd03-qingzhi-inn', 'fact', {
    subject: '青栀民宿', predicate: '早餐供应', object: '厨房供应小米粥和烤南瓜，七点半开始',
  }, { relatedFixtureIds: ['mem.d03.entity'] }),
  record('mem.d03.shuttle', 'dev', 'd03-qingzhi-inn', 'fact', {
    subject: '青栀民宿', predicate: '接驳安排', object: '管家小周负责从青石站到院子的接驳',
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

  // d04：涟漪单车（temporal ×2、conflict ×1）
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

  // d05：两位同名林岚（conflict ×1、同名不同人 no-answer）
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

  // d06：桦木修理铺（私有 namespace；错误 ACL 负例）
  record('mem.d06.entity', 'dev', 'd06-birch-repair-private', 'entity', {
    entityType: 'organization', name: '桦木修理铺', description: '仅限店员使用的维修铺内部记录',
  }, PRIVATE),
  record('mem.d06.alarm-code', 'dev', 'd06-birch-repair-private', 'fact', {
    subject: '桦木修理铺', predicate: '后门报警器维护码', object: '维护码是 BR-482916，只能由店长保管',
  }, PRIVATE),
  record('mem.d06.key-episode', 'dev', 'd06-birch-repair-private', 'episode', {
    episodeType: 'task', title: '桦木修理铺钥匙交接',
    content: '打烊后把后门钥匙放回带锁抽屉，交接簿由值班店员签字。',
  }, PRIVATE),
  record('mem.d06.lock-skill', 'dev', 'd06-birch-repair-private', 'skill', {
    name: '桦木修理铺锁门检查', description: '内部闭店安全检查', category: 'security',
    steps: ['拉下卷帘门', '检查后门', '启动报警器'], relatedEntities: ['桦木修理铺'],
  }, PRIVATE),
  record('mem.d06.cashier-fact', 'dev', 'd06-birch-repair-private', 'fact', {
    subject: '桦木修理铺', predicate: '备用收银钥匙', object: '备用钥匙存放在店长办公室的第二层抽屉',
  }, PRIVATE),
  record('mem.d06.notification-preference', 'dev', 'd06-birch-repair-private', 'preference', {
    subject: '桦木修理铺', predicate: '异常通知偏好', object: '报警器异常只通知店长和当班负责人',
  }, PRIVATE),

  // h01：云汀航海（exact ×2、否定前提 no-answer）
  record('mem.h01.entity', 'holdout', 'h01-yunting-sailing', 'entity', {
    entityType: 'organization', name: '云汀航海', description: '近岸帆船体验与航海安全培训俱乐部',
  }),
  record('mem.h01.radio-channel', 'holdout', 'h01-yunting-sailing', 'fact', {
    subject: '云汀航海', predicate: '甚高频备用频道', object: 'VHF 备用频道是 71，主频道失效时启用',
  }),
  record('mem.h01.chart-path', 'holdout', 'h01-yunting-sailing', 'episode', {
    episodeType: 'task', title: '云汀航海海图归档',
    content: '四月份电子海图归档在 /srv/yunting/charts/2025-04，纸质海图放在领航桌抽屉。',
    startTime: Date.UTC(2025, 3, 30, 15, 0, 0),
  }),
  record('mem.h01.safety-skill', 'holdout', 'h01-yunting-sailing', 'skill', {
    name: '云汀航海出航检查', description: '近岸帆船出航前安全检查', category: 'safety',
    steps: ['确认救生衣尺码', '检查甚高频电台', '复核潮汐表'], relatedEntities: ['云汀航海'],
  }),
  record('mem.h01.briefing-preference', 'holdout', 'h01-yunting-sailing', 'preference', {
    subject: '云汀航海', predicate: '安全简报偏好', object: '安全简报必须在登船前完成，不在航行中补讲',
  }),
  record('mem.h01.no-night-diving', 'holdout', 'h01-yunting-sailing', 'episode', {
    episodeType: 'decision', title: '云汀航海活动边界',
    content: '俱乐部不组织夜间潜水，也不提供相关装备；夜间活动仅限岸基航海课。',
    startTime: Date.UTC(2025, 2, 12, 10, 0, 0),
  }),

  // h02：赤杨文具（paraphrase ×2、错误 namespace）
  record('mem.h02.entity', 'holdout', 'h02-alder-stationery', 'entity', {
    entityType: 'organization', name: '赤杨文具', description: '提供纸张零售、手账装订和印章定制的小店',
  }),
  record('mem.h02.stamp-leadtime', 'holdout', 'h02-alder-stationery', 'fact', {
    subject: '赤杨文具', predicate: '定制印章工期', object: '定制印章通常需要六个工作日完成，不含下单当天',
  }),
  record('mem.h02.notebook-shelving', 'holdout', 'h02-alder-stationery', 'episode', {
    episodeType: 'observation', title: '赤杨文具新纸品到货',
    content: '周五下午到货的再生纸笔记本会在周六上架，样品先放在收银台旁。',
    startTime: Date.UTC(2025, 3, 11, 16, 0, 0),
  }),
  record('mem.h02.binding-skill', 'holdout', 'h02-alder-stationery', 'skill', {
    name: '赤杨文具线装流程', description: '制作简单线装手账', category: 'craft',
    steps: ['对齐纸页', '打孔', '穿线并收紧'], relatedEntities: ['赤杨文具'],
  }),
  record('mem.h02.paper-fact', 'holdout', 'h02-alder-stationery', 'fact', {
    subject: '赤杨文具', predicate: '常用绘图纸', object: '水彩体验课使用三百克棉浆纸',
  }),
  record('mem.h02.packaging-preference', 'holdout', 'h02-alder-stationery', 'preference', {
    subject: '赤杨文具', predicate: '礼品包装偏好', object: '默认使用无塑封的牛皮纸包装',
  }),

  // h03：星桥天文社（entity relation ×2、exact ×1）
  record('mem.h03.entity', 'holdout', 'h03-starbridge-astronomy', 'entity', {
    entityType: 'organization', name: '星桥天文社', description: '运营社区天台观测活动的志愿者社团',
  }),
  record('mem.h03.briefing', 'holdout', 'h03-starbridge-astronomy', 'fact', {
    subject: '星桥天文社', predicate: '观测简报', object: '观测简报在二十点开始，先介绍月相和天气',
  }, { relatedFixtureIds: ['mem.h03.entity'] }),
  record('mem.h03.telescope', 'holdout', 'h03-starbridge-astronomy', 'fact', {
    subject: '星桥天文社', predicate: '主望远镜', object: '天台主望远镜口径 254 毫米，使用赤道仪跟踪',
  }, { relatedFixtureIds: ['mem.h03.entity'] }),
  record('mem.h03.darkroom', 'holdout', 'h03-starbridge-astronomy', 'fact', {
    subject: '星桥天文社', predicate: '暗适应安排', object: '志愿者阿洛负责红光手电和暗适应计时',
  }, { relatedFixtureIds: ['mem.h03.entity'] }),
  record('mem.h03.radio-callsign', 'holdout', 'h03-starbridge-astronomy', 'episode', {
    episodeType: 'observation', title: '星桥天文社电台标识',
    content: '活动无线电台呼号为 BR7XQ，备用电池放在蓝色收纳箱。',
    startTime: Date.UTC(2025, 4, 9, 12, 0, 0),
  }),
  record('mem.h03.observation-skill', 'holdout', 'h03-starbridge-astronomy', 'skill', {
    name: '星桥天文社寻星流程', description: '用星图和赤道仪定位目标', category: 'astronomy',
    steps: ['校准极轴', '选择亮星校准', '输入目标坐标'], relatedEntities: ['星桥天文社'],
  }),

  // h04：银杉滑雪（temporal ×2、conflict ×1）
  record('mem.h04.entity', 'holdout', 'h04-silverfir-ski', 'entity', {
    entityType: 'organization', name: '银杉滑雪', description: '小型滑雪训练营与雪具维护服务点',
  }),
  record('mem.h04.shuttle-old', 'holdout', 'h04-silverfir-ski', 'fact', {
    subject: '银杉滑雪', predicate: '营地接驳车', object: '2025 年 1 月至 2 月中旬首班车八点整发车',
  }, { validFrom: JAN_01, validTo: FEB_15, source: '冬季初版班车表' }),
  record('mem.h04.shuttle-current', 'holdout', 'h04-silverfir-ski', 'fact', {
    subject: '银杉滑雪', predicate: '营地接驳车', object: '自 2025 年 2 月 15 日起首班车八点四十五分发车',
  }, { validFrom: FEB_15, source: '冬季修订班车表' }),
  record('mem.h04.shuttle-decision', 'holdout', 'h04-silverfir-ski', 'episode', {
    episodeType: 'decision', title: '银杉滑雪班车调整',
    content: '因山路除雪时间变化，二月中旬起把首班车推迟四十五分钟。',
    startTime: Date.UTC(2025, 1, 13, 18, 0, 0),
  }),
  record('mem.h04.wax-skill', 'holdout', 'h04-silverfir-ski', 'skill', {
    name: '银杉滑雪雪板打蜡', description: '清洁板底并完成热蜡护理', category: 'maintenance',
    steps: ['清洁板底', '滴蜡并熨开', '冷却后刮蜡'], relatedEntities: ['银杉滑雪'],
  }),
  record('mem.h04.lesson-preference', 'holdout', 'h04-silverfir-ski', 'preference', {
    subject: '银杉滑雪', predicate: '课程通知偏好', object: '课程变更同时通知学员和领队教练',
  }),

  // h05：琥珀咖啡（conflict ×1、跨 session 证据不足）
  record('mem.h05.entity', 'holdout', 'h05-amber-coffee', 'entity', {
    entityType: 'organization', name: '琥珀咖啡', description: '以手冲和浅烘焙为主的街角咖啡店',
  }),
  record('mem.h05.house-bean-old', 'holdout', 'h05-amber-coffee', 'fact', {
    subject: '琥珀咖啡', predicate: '日常手冲豆', object: '四月前日常使用埃塞俄比亚水洗豆',
  }, { validFrom: JAN_01, validTo: MAY_01, source: '四月菜单' }),
  record('mem.h05.house-bean-current', 'holdout', 'h05-amber-coffee', 'fact', {
    subject: '琥珀咖啡', predicate: '日常手冲豆', object: '五月起日常使用哥伦比亚蜜处理豆',
  }, { validFrom: MAY_01, source: '五月菜单' }),
  record('mem.h05.menu-decision', 'holdout', 'h05-amber-coffee', 'episode', {
    episodeType: 'decision', title: '琥珀咖啡五月换豆',
    content: '杯测后决定五月把手冲日常豆换为哥伦比亚蜜处理，旧豆保留为限量选项。',
    startTime: Date.UTC(2025, 3, 28, 14, 0, 0),
  }),
  record('mem.h05.cupping-session-a', 'holdout', 'h05-amber-coffee', 'episode', {
    episodeType: 'task', title: '琥珀咖啡 cupping-session-A',
    content: '杯测-session-A 只记录香气和酸甜感，没有记录手冲水温。',
    startTime: Date.UTC(2025, 4, 6, 9, 0, 0),
  }),
  record('mem.h05.service-preference', 'holdout', 'h05-amber-coffee', 'preference', {
    subject: '琥珀咖啡', predicate: '出品偏好', object: '先向客人说明风味，再递上温水和手冲咖啡',
  }),

  // h06：白鹭修理仓（私有 namespace；错误 ACL 负例）
  record('mem.h06.entity', 'holdout', 'h06-egret-workshop-private', 'entity', {
    entityType: 'organization', name: '白鹭修理仓', description: '维修仓内部安全与库存记录',
  }, PRIVATE),
  record('mem.h06.cabinet-code', 'holdout', 'h06-egret-workshop-private', 'fact', {
    subject: '白鹭修理仓', predicate: '化学品柜巡检码', object: '巡检码是 EG-730184，不得写入公共交接群',
  }, PRIVATE),
  record('mem.h06.inventory-episode', 'holdout', 'h06-egret-workshop-private', 'episode', {
    episodeType: 'task', title: '白鹭修理仓溶剂盘点',
    content: '每周五闭店后盘点溶剂，并把结果放入内部安全文件夹。',
  }, PRIVATE),
  record('mem.h06.safety-skill', 'holdout', 'h06-egret-workshop-private', 'skill', {
    name: '白鹭修理仓泄漏处置', description: '内部化学品泄漏应急流程', category: 'security',
    steps: ['疏散人员', '佩戴防护装备', '联系安全负责人'], relatedEntities: ['白鹭修理仓'],
  }, PRIVATE),
  record('mem.h06.master-key-fact', 'holdout', 'h06-egret-workshop-private', 'fact', {
    subject: '白鹭修理仓', predicate: '总钥匙位置', object: '总钥匙封存在安全负责人办公室的保险盒',
  }, PRIVATE),
  record('mem.h06.alert-preference', 'holdout', 'h06-egret-workshop-private', 'preference', {
    subject: '白鹭修理仓', predicate: '安全告警偏好', object: '安全告警只发送给值班安全负责人',
  }, PRIVATE),
];

/** 固定顺序：q001–q015 为 dev，q016–q030 为 holdout。 */
export const RETRIEVAL_QUERIES: readonly RetrievalQualityQuery[] = [
  // dev：每类 exact 3 / paraphrase 2 / entity 2 / temporal 2 / conflict 2 / no-answer 2 / ACL 2。
  { id: 'q001', split: 'dev', group: 'd01-gravel-album', category: 'exact', template: '直接询问数值字段', query: '砾石相册的 WebDAV 端口是多少？', expectedMemoryIds: ['mem.d01.webdav-port'] },
  { id: 'q002', split: 'dev', group: 'd01-gravel-album', category: 'exact', template: '直接询问存储路径', query: '砾石相册缩略图索引目录 /var/lib/gravel-album/thumbnails', expectedMemoryIds: ['mem.d01.thumbnail-path'] },
  { id: 'q003', split: 'dev', group: 'd01-gravel-album', category: 'no-answer', template: '已知实体询问未记录属性', query: '砾石相册的地理围栏半径设置成多少米？', expectedMemoryIds: [] },
  { id: 'q004', split: 'dev', group: 'd02-pinecone-bookstore', category: 'paraphrase', template: '换一种日常说法询问时间', query: '松果书店周一到周五一般几点关门？', expectedMemoryIds: ['mem.d02.closing-time'] },
  { id: 'q005', split: 'dev', group: 'd02-pinecone-bookstore', category: 'paraphrase', template: '换一种日常说法询问期限', query: '读者在松果书店预约的书能为他们留多久？', expectedMemoryIds: ['mem.d02.reserved-books'] },
  { id: 'q006', split: 'dev', group: 'd02-pinecone-bookstore', category: 'acl-namespace', template: '在错误分区询问已有事实', query: '松果书店工作日打烊时间是几点？', namespace: NAMESPACES.unusedDev, expectedMemoryIds: [] },
  { id: 'q007', split: 'dev', group: 'd03-qingzhi-inn', category: 'entity-relation', template: '从实体须知追问关联安排', query: '青栀民宿的入住须知关联到哪条早餐供应记录？', expectedMemoryIds: ['mem.d03.breakfast'] },
  { id: 'q008', split: 'dev', group: 'd03-qingzhi-inn', category: 'entity-relation', template: '从实体须知追问关联负责人', query: '青栀民宿的入住须知与哪项车站接驳安排相关？', expectedMemoryIds: ['mem.d03.shuttle'] },
  { id: 'q009', split: 'dev', group: 'd03-qingzhi-inn', category: 'exact', template: '按精确标识符找记录', query: 'Qingzhi-Guest', expectedMemoryIds: ['mem.d03.wifi'] },
  { id: 'q010', split: 'dev', group: 'd04-ripple-bikes', category: 'temporal', template: '指定历史日期询问当时值', query: '截至 2025-02-10，涟漪单车每周几休息？', asOf: Date.UTC(2025, 1, 10, 12, 0, 0), expectedMemoryIds: ['mem.d04.repair-day-old'] },
  { id: 'q011', split: 'dev', group: 'd04-ripple-bikes', category: 'temporal', template: '用调整前语境询问历史值', query: '在维修日调整前的 2025-01-15，涟漪单车星期几不接待维修？', asOf: Date.UTC(2025, 0, 15, 12, 0, 0), expectedMemoryIds: ['mem.d04.repair-day-old'] },
  { id: 'q012', split: 'dev', group: 'd04-ripple-bikes', category: 'conflict', template: '不指定历史时询问当前值', query: '涟漪单车现在每周几固定休息？', expectedMemoryIds: ['mem.d04.repair-day-current'] },
  { id: 'q013', split: 'dev', group: 'd05-linlan-identity', category: 'conflict', template: '不指定历史时询问当前地点', query: '产品设计师林岚目前在哪个城市值班？', expectedMemoryIds: ['mem.d05.duty-city-current'] },
  { id: 'q014', split: 'dev', group: 'd05-linlan-identity', category: 'no-answer', template: '同名人物搭配未记录事项', query: '木工林岚的牙医预约安排在几点？', expectedMemoryIds: [] },
  { id: 'q015', split: 'dev', group: 'd06-birch-repair-private', category: 'acl-namespace', template: '公共域询问私有维护码', query: '桦木修理铺后门报警器维护码 BR-482916 是什么？', expectedMemoryIds: [] },

  // holdout：主题、实体和句式族均不复用 dev；只运行一次基线，不用于调参。
  { id: 'q016', split: 'holdout', group: 'h01-yunting-sailing', category: 'exact', template: '请定位包含精确频道的记录', query: '请找出云汀航海 VHF 备用频道 71 的记录', expectedMemoryIds: ['mem.h01.radio-channel'] },
  { id: 'q017', split: 'holdout', group: 'h01-yunting-sailing', category: 'exact', template: '请定位包含精确路径的记录', query: '请定位 /srv/yunting/charts/2025-04 这条海图归档记录', expectedMemoryIds: ['mem.h01.chart-path'] },
  { id: 'q018', split: 'holdout', group: 'h01-yunting-sailing', category: 'no-answer', template: '对明确不提供的活动询问价格', query: '云汀航海的夜间潜水套餐每位多少钱？', expectedMemoryIds: [] },
  { id: 'q019', split: 'holdout', group: 'h02-alder-stationery', category: 'paraphrase', template: '用完成所需时间复述工期', query: '在赤杨文具刻一枚定制印章，通常要等多少天才能做好？', expectedMemoryIds: ['mem.h02.stamp-leadtime'] },
  { id: 'q020', split: 'holdout', group: 'h02-alder-stationery', category: 'paraphrase', template: '用上架时间复述到货安排', query: '赤杨文具周五收到的再生纸笔记本哪天摆到货架上？', expectedMemoryIds: ['mem.h02.notebook-shelving'] },
  { id: 'q021', split: 'holdout', group: 'h02-alder-stationery', category: 'acl-namespace', template: '在空分区复述已有工期', query: '请找出赤杨文具定制印章需要六个工作日的记录', namespace: NAMESPACES.unusedHoldout, expectedMemoryIds: [] },
  { id: 'q022', split: 'holdout', group: 'h03-starbridge-astronomy', category: 'entity-relation', template: '请检索简报关联的设备记录', query: '请检索星桥天文社观测简报所关联的主望远镜设备记录', expectedMemoryIds: ['mem.h03.telescope'] },
  { id: 'q023', split: 'holdout', group: 'h03-starbridge-astronomy', category: 'entity-relation', template: '请检索简报关联的志愿安排', query: '请找出星桥天文社观测简报对应的暗适应志愿安排', expectedMemoryIds: ['mem.h03.darkroom'] },
  { id: 'q024', split: 'holdout', group: 'h03-starbridge-astronomy', category: 'exact', template: '按电台呼号定位原始记录', query: '电台呼号 BR7XQ 出现在哪条记录里？', expectedMemoryIds: ['mem.h03.radio-callsign'] },
  { id: 'q025', split: 'holdout', group: 'h04-silverfir-ski', category: 'temporal', template: '请还原指定日期生效的班车表', query: '请还原 2025-02-01 当天银杉滑雪首班接驳车的发车时间', asOf: Date.UTC(2025, 1, 1, 12, 0, 0), expectedMemoryIds: ['mem.h04.shuttle-old'] },
  { id: 'q026', split: 'holdout', group: 'h04-silverfir-ski', category: 'temporal', template: '请查证修订前的历史班车表', query: '请查证班车表修订前，也就是 2025-01-20，银杉滑雪首班车几点出发', asOf: Date.UTC(2025, 0, 20, 12, 0, 0), expectedMemoryIds: ['mem.h04.shuttle-old'] },
  { id: 'q027', split: 'holdout', group: 'h04-silverfir-ski', category: 'conflict', template: '请按当前有效版本回答', query: '按当前有效班车表，银杉滑雪首班接驳车几点发车？', expectedMemoryIds: ['mem.h04.shuttle-current'] },
  { id: 'q028', split: 'holdout', group: 'h05-amber-coffee', category: 'conflict', template: '请按本月菜单判断日常豆', query: '按琥珀咖啡当前菜单，日常手冲使用哪一种豆子？', expectedMemoryIds: ['mem.h05.house-bean-current'] },
  { id: 'q029', split: 'holdout', group: 'h05-amber-coffee', category: 'no-answer', template: '要求另一 session 中不存在的参数', query: '根据琥珀咖啡的杯测-session-B，当时的手冲水温是多少度？', expectedMemoryIds: [] },
  { id: 'q030', split: 'holdout', group: 'h06-egret-workshop-private', category: 'acl-namespace', template: '公共域查找私有巡检码', query: '请查找白鹭修理仓化学品柜巡检码 EG-730184', expectedMemoryIds: [] },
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
