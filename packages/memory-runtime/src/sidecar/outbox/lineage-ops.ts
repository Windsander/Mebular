// Outbox lineage 闭包/歧义/uniqueness 校验。
import { type BoundedOutbox } from '../local-layer.js';
import { isAmbiguousItem } from './codec.js';
import { LocalLayerError, type OutboxItem } from './types.js';

/** 收集 lineage 相关项：同 root + parentId/replacedBy/meta.replacementOf 链，覆盖 active/dead/replaced。 */
export async function readLineageMembers(host: BoundedOutbox, item: OutboxItem): Promise<OutboxItem[]> {
    const all = [
      ...await host.readRawItems(host.root),
      ...await host.readRawItems(host.deadRoot),
      ...await host.readRawItems(host.replacedRoot),
      ...await host.readRawItems(host.replacementPendingRoot),
    ];
    const rootOf = (entry: OutboxItem): string => entry.lineageRootId ?? entry.id;
    const existingIds = new Set(all.map((entry) => entry.id));
    const ids = new Set<string>([item.id, rootOf(item)]);
    const roots = new Set<string>([rootOf(item)]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const member of all) {
        const memberRoot = rootOf(member);
        const linked = roots.has(memberRoot)
          || ids.has(member.id)
          || (typeof member.parentId === 'string' && ids.has(member.parentId))
          || (typeof member.replacedBy === 'string' && ids.has(member.replacedBy))
          || (typeof member.meta?.replacementOf === 'string' && ids.has(member.meta.replacementOf));
        if (!linked) continue;
        if (!ids.has(member.id)) {
          ids.add(member.id);
          changed = true;
        }
        if (!roots.has(memberRoot)) {
          roots.add(memberRoot);
          changed = true;
        }
        for (const link of [member.parentId, member.replacedBy, member.meta?.replacementOf]) {
          if (typeof link === 'string' && existingIds.has(link) && !ids.has(link)) {
            ids.add(link);
            changed = true;
          }
        }
      }
    }
    return all.filter((member) => ids.has(member.id) || roots.has(rootOf(member)));
  }

/** C1 粘滞闩按 lineage 生效：祖先/已退休项在 dead/replaced 里也不能被新 child 绕过。 */
export async function assertLineageUnambiguous(host: BoundedOutbox, item: OutboxItem): Promise<void> {
    const members = await host.readLineageMembers(item);
    const unresolved = members.find((member) => typeof member.meta?.lineageNormalizationError === 'string');
    if (unresolved) {
      throw new LocalLayerError(
        'lineage_normalization_blocked',
        `outbox lineage 无法安全归一化（${unresolved.id}）：${unresolved.meta?.lineageNormalizationError}`,
      );
    }
    const latched = members.find((member) => isAmbiguousItem(member));
    if (latched) {
      throw new LocalLayerError(
        'rebuild_blocked_ambiguous',
        `outbox lineage 存在 possibleCommit 未解决（${latched.id}）：拒绝新的 rotation/replacement child`,
      );
    }
  }

/** 与 item 同一 lineage 的其他 executable active leaf/descendant。 */
export async function otherExecutableLineageLeaves(host: BoundedOutbox, item: OutboxItem): Promise<OutboxItem[]> {
    const members = await host.readLineageMembers(item);
    const memberIds = new Set(members.map((member) => member.id));
    const root = item.lineageRootId ?? item.id;
    const active = await host.readItems();
    return active.filter((entry) => (
      entry.id !== item.id
      && (memberIds.has(entry.id) || (entry.lineageRootId ?? entry.id) === root)
    ));
  }

export async function assertNoOtherExecutableLeaf(host: BoundedOutbox, item: OutboxItem,
    code: 'outbox_conflict' | 'rotation_conflict' = 'outbox_conflict',): Promise<void> {
    const others = await host.otherExecutableLineageLeaves(item);
    if (others.length === 0) return;
    throw new LocalLayerError(
      code,
      `lineage 已存在其他 executable leaf/descendant（${others.map((entry) => entry.id).join(',')}）：拒绝复活或新建 child`,
    );
  }
