// 存储接口（AB Phase 2：显式 WritePermit + durable batch + read-through 契约）

import type { Node, Edge, Event } from '../types/index.js';
import type { NodeFilter, EdgeFilter, EventFilter } from '../types/index.js';
import { StorageError } from '../errors.js';
import type {
  WritePermit,
  WriteSession,
  MaintenanceFence,
  StorageWriteCoordinator,
} from './WritePermit.js';

export type { NodeFilter, EdgeFilter, EventFilter };

export const MAX_DURABLE_BATCH_OPS = 500;
export const MAX_DURABLE_BATCH_BYTES = 1024 * 1024;
export const MAX_DURABLE_META_BYTES = 512 * 1024;
export const MAX_PROGRESS_COUNT = 1000;
export const MAX_PROGRESS_BYTES = 256 * 1024;
export const MAX_OP_PURGE_FILTERS_BYTES = 128 * 1024;
export const MAX_REQUEST_MARKERS_COUNT = 1000;
export const MAX_REQUEST_MARKERS_BYTES = 64 * 1024;
export const PROGRESS_TTL_MS = 24 * 60 * 60 * 1000;
export const REQUEST_MARKER_TTL_MS = 24 * 60 * 60 * 1000;

export class DurableBatchError extends StorageError {
  readonly details?: Record<string, unknown>;
  readonly retryable: boolean;
  constructor(code: string, message: string, details?: Record<string, unknown>, retryable = false) {
    super(message, code);
    this.name = 'DurableBatchError';
    this.details = details;
    this.retryable = retryable;
  }
}

export interface AuthorClock {
  authorCounter: number;
  vectorClock: Record<string, number>;
}

export type StorageMetaValue = string | number | boolean | null | Record<string, unknown> | unknown[];
export type StorageMetaMap = Record<string, StorageMetaValue>;

export interface DurableProgressInput {
  operationId: string;
  subOpKey: string;
  index: number;
  payloadHash: string;
  nextCursor?: string | null;
  watermark?: string | null;
  final: boolean;
}

export interface DurableProgressRecord {
  operationId: string;
  subOpKey: string;
  index: number;
  payloadHash: string;
  nextCursor?: string | null;
  watermark?: string | null;
  final: boolean;
  updatedAt: number;
  expiresAt: number;
}

export interface InternalEventSpec {
  type:
    | 'node_created'
    | 'node_updated'
    | 'node_deleted'
    | 'edge_created'
    | 'edge_updated'
    | 'edge_deleted'
    | 'internal_object_op'
    | string;
  data: Record<string, unknown>;
  namespace?: string;
}

export interface EventMaterializer {
  materializeLocal(
    spec: InternalEventSpec,
    alloc: {
      author: string;
      counter: number;
      vectorClock: Record<string, number>;
      timestamp: number;
    },
  ): Promise<Event>;
}

export interface InternalObjectDeleteData {
  v: 1;
  opId: string;
  op: 'delete';
  scopeHash: string;
  requestHash: string;
  at: number;
  namespace: string;
  keyHash: string;
  targets: Array<{ id: string; namespace: string }>;
  targetCount: number;
  targetDigest: string;
  result: {
    deletedIds: string[];
    count: number;
    notFoundIds: string[];
    partial: false;
    forbiddenIds?: string[];
    internalIds?: string[];
    detailsDeleted?: string[];
  };
}

export interface InternalObjectReintentData {
  v: 1;
  opId: string;
  op: 'reintent';
  scopeHash: string;
  requestHash: string;
  at: number;
  from: { lineageRootId: string; leafId: string; requestId: string };
  to: { lineageRootId: string; id: string; requestId: string };
  newBodyHash: string;
  oldScopeHash: string;
  oldRequestId: string;
  supersedes: true;
}

export type InternalObjectOpData = InternalObjectDeleteData | InternalObjectReintentData;

export type InternalOpResult =
  | {
      deletedIds: string[];
      count: number;
      notFoundIds: string[];
      partial: false;
      forbiddenIds?: string[];
      internalIds?: string[];
      detailsDeleted?: string[];
    }
  | {
      from: { lineageRootId: string; leafId: string; requestId: string };
      to: { lineageRootId: string; id: string; requestId: string };
      supersedes: true;
      newBodyHash: string;
      oldScopeHash: string;
      oldRequestId: string;
    };

export interface DurableBatchExpect {
  marker?: { scopeHash: string; requestHash: string } | null;
  currentRevision?: number | null;
  highWater?: string | null;
  targetIds?: string[];
}

export interface ProjectionResult {
  puts?: Node[];
  edgePuts?: Edge[];
  deleteNodes?: string[];
  deleteEdges?: string[];
  tombstones?: Node[];
}

export interface DurableBatchInput {
  eventSpecs?: InternalEventSpec[];
  exactEvents?: Event[];
  puts?: Node[];
  edgePuts?: Edge[];
  deleteNodes?: string[];
  deleteEdges?: string[];
  tombstones?: Node[];
  opRecord?: { scopeHash: string; requestHash: string };
  expect?: DurableBatchExpect;
  prepareProjections?: (ctx: {
    localEvents: Event[];
    exactEvents: Event[];
    authorCounterBase: number;
  }) => Promise<ProjectionResult> | ProjectionResult;
  progress?: DurableProgressInput;
  /** 事件 author（EventLog 显式传入 deviceId；缺省用 adapter 配置）。 */
  author?: string;
  /** 事件 materializer（EventLog 注入 signer/签名逻辑；缺省用 adapter 配置）。 */
  materializer?: EventMaterializer;
  /** 事件来源 operation 名（localEvents 回调 source.operation）。 */
  operation?: string;
  /** 内部扩展：namespace purge 等事务内更新 opPurgeFilters（完整替换该键）。 */
  metaEntries?: Record<string, StorageMetaValue>;
}

export interface CommitDurableBatchResult {
  status: 'committed' | 'duplicate' | 'conflict' | 'not_found';
  localEvents?: Event[];
  exactEvents?: Event[];
  progress?: {
    operationId: string;
    subOpKey: string;
    index: number;
    payloadHash: string;
    nextCursor?: string | null;
    watermark?: string | null;
    final: boolean;
    committed: true;
    expiresAt: number;
  };
  result?: InternalOpResult;
  opId?: string;
  opAt?: number;
  storageWriteEpoch?: number;
}

export interface InternalCommitInput {
  eventSpecs: InternalEventSpec[];
  puts: Node[];
  tombstones: Node[];
  opRecord?: { scopeHash: string; requestHash: string };
  expect: DurableBatchExpect;
}

export interface InternalCommitResult {
  status: 'committed' | 'duplicate' | 'conflict' | 'not_found';
  result?: InternalOpResult;
  opId?: string;
  opAt?: number;
}

export interface ConsistentReadView {
  readonly frozenEpoch: number;
  getNode(id: string): Promise<Node | null>;
  listNodes(filter?: NodeFilter): Promise<Node[]>;
  getEdge(id: string): Promise<Edge | null>;
  listEdges(filter?: EdgeFilter): Promise<Edge[]>;
  getEvent(id: string): Promise<Event | null>;
  listEvents(filter?: EventFilter): Promise<Event[]>;
  getStorageMeta(): Promise<StorageMetaMap>;
  end(): Promise<{ epoch: number; consistent: boolean }>;
}

export interface PurgeNamespaceResult {
  namespace: string;
  eventIds?: string[];
  nodesDeleted: number;
  edgesDeleted: number;
  eventsDeleted: number;
  opRecordsDeleted: number;
  opPurgeFiltersUpdated: number;
  warning?: string;
  storageWriteEpoch?: number;
}

export interface StorageAdapter {
  // 节点操作（写必须显式 permit）
  putNode(node: Node, permit: WritePermit): Promise<void>;
  getNode(id: string): Promise<Node | null>;
  deleteNode(id: string, permit: WritePermit): Promise<void>;
  listNodes(filter?: NodeFilter): Promise<Node[]>;

  // 边操作
  putEdge(edge: Edge, permit: WritePermit): Promise<void>;
  getEdge(id: string): Promise<Edge | null>;
  deleteEdge(id: string, permit: WritePermit): Promise<void>;
  listEdges(filter?: EdgeFilter): Promise<Edge[]>;

  // 事件操作
  putEvent(event: Event, permit: WritePermit): Promise<void>;
  getEvent(id: string): Promise<Event | null>;
  deleteEvent(id: string, permit: WritePermit): Promise<void>;
  listEvents(filter?: EventFilter): Promise<Event[]>;

  // durable 事务引擎
  getCoordinator(): StorageWriteCoordinator;
  commitDurableBatch(input: DurableBatchInput, permit: WritePermit): Promise<CommitDurableBatchResult>;
  commitInternalObject(input: InternalCommitInput, permit: WritePermit): Promise<InternalCommitResult>;
  commitMaintenanceBatch(
    input: DurableBatchInput,
    permit: WritePermit,
    maintenance: MaintenanceFence,
  ): Promise<CommitDurableBatchResult>;
  commitMaintenanceInternalObject(
    input: InternalCommitInput,
    permit: WritePermit,
    maintenance: MaintenanceFence,
  ): Promise<InternalCommitResult>;

  // 读一致性与 storage meta
  ensureFreshView(options?: { mode?: 'exclusive' | 'read' }): Promise<void>;
  getCommittedWriteEpoch(): Promise<number>;
  getAuthorClock(): Promise<AuthorClock>;
  getStorageMeta(): Promise<StorageMetaMap>;
  beginConsistentRead(): Promise<ConsistentReadView>;

  // boot / 维护
  migrateSchema(permit: WritePermit): Promise<void>;
  compact(permit: WritePermit): Promise<void>;
  purgeNamespace(namespace: string, permit: WritePermit): Promise<PurgeNamespaceResult>;

  // 通用操作
  close(): Promise<void>;
}

/** C2.1 维护专用存储 API 类型（fence 为必填位置参数，普通/维护接口类型分离）。 */
export interface MaintenanceStorageApi {
  commitMaintenanceBatch(
    input: DurableBatchInput,
    permit: WritePermit,
    maintenance: MaintenanceFence,
  ): Promise<CommitDurableBatchResult>;
  commitMaintenanceInternalObject(
    input: InternalCommitInput,
    permit: WritePermit,
    maintenance: MaintenanceFence,
  ): Promise<InternalCommitResult>;
}

export interface StorageSnapshot {
  nodes: Node[];
  edges: Edge[];
  events: Event[];
  clock: Record<string, number>;
}

export type { WritePermit, WriteSession, MaintenanceFence };
