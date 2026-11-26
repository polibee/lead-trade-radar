/**
 * 跟单席位（docs/spec.md §6.2）。
 *
 * 带单员满员时 detail 的 currentCopyCount === maxCopyCount；腾出一个位置后
 * 下一次轮询就能看到差值 > 0。这里只做纯计算与文案，状态持久化在 store 的 slot_state。
 */

export interface SlotReading {
  /** 剩余可跟单位；为 null 表示接口没给全，无法判断。 */
  remaining: number | null;
  current: number | null;
  max: number | null;
}

/** 从 detail 的两个字段算出剩余名额；任一缺失或上限非正 → null。 */
export function readSlots(currentCopyCount: number | null, maxCopyCount: number | null): SlotReading {
  const usable =
    currentCopyCount !== null &&
    maxCopyCount !== null &&
    Number.isFinite(currentCopyCount) &&
    Number.isFinite(maxCopyCount) &&
    maxCopyCount > 0;
  if (!usable) {
    return { remaining: null, current: currentCopyCount, max: maxCopyCount };
  }
  // 币安偶尔让 current 略超 max（缓存/并发），剩余数不允许为负。
  return {
    remaining: Math.max(0, maxCopyCount - currentCopyCount),
    current: currentCopyCount,
    max: maxCopyCount,
  };
}

/**
 * 上一次满员（0 个空位）、这次有空位 → 需要提醒。
 * 首次运行（previous 为 null）不提醒：否则一启动就为「本来就有空位」的项目刷一条。
 */
export function isSlotOpened(previousRemaining: number | null, nextRemaining: number | null): boolean {
  if (nextRemaining === null || nextRemaining <= 0) return false;
  return previousRemaining === 0;
}

/** 空位提醒文案。强调可能已被秒抢，避免让人以为追到了稳赚机会。 */
export function renderSlotOpened(params: { label: string; reading: SlotReading; at: string }): string {
  const { label, reading, at } = params;
  const current = reading.current ?? 0;
  const max = reading.max ?? 0;
  const remaining = reading.remaining ?? 0;
  return [
    `🟡 ${label} · 腾出跟单位置`,
    `剩余 ${remaining} 个（当前 ${current}/${max} 人）`,
    `${at} 检测到；币安接口有秒级缓存延迟，名额可能已被抢完`,
    "是否跟单请自行核对他的当前持仓与风险。",
  ].join("\n");
}
