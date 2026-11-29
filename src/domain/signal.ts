/**
 * 信号组装（docs/spec.md §6）：把「一笔订单 + 账本迁移 + 平仓记录」拼成一条待推送信号。
 * 只做计算，不渲染、不入库。
 */

import type { Action } from "./order.ts";
import { assessLiquidity, medianHoldingMs, type DepthSnapshot, type LiquidityAssessment } from "./followability.ts";
import type { ClosedPosition, Direction, LeadOrder, TraderDetail } from "./types.ts";

export interface TraderRef {
  id: string;
  portfolioId: string;
  label: string;
}

export interface OrderSignal {
  kind: "order";
  trader: TraderRef;
  order: LeadOrder;
  action: Action;
  direction: Direction;
  /** 下单前推定持仓；账本未知时 null。 */
  netBefore: number | null;
  netAfter: number | null;
  avgOpenPrice: number | null;
  notionalUsd: number;
  /** 名义额 / 带单员保证金余额；拿不到保证金时 null。 */
  marginRatio: number | null;
  /** 现价；拉不到时为 null。 */
  markPrice: number | null;
  /** 加仓前相对本轮均价的价格变动（多空同号：负数=浮亏）。 */
  pnlPctBefore: number | null;
  /** 浮亏状态下加仓（摊平）。 */
  averagingDown: boolean;
  /** 0.1% 深度评估；拉不到盘口时为 null。 */
  liquidity: LiquidityAssessment | null;
  /** 同币种历史中位持仓；样本不足时 null。 */
  medianHoldMs: number | null;
  leverage: number | null;
  roi: number | null;
  holdingMs: number | null;
  /** 匹配到的平仓记录上的开仓均价 / 平仓均价；没有记录时 null。 */
  closedEntryPrice: number | null;
  closedExitPrice: number | null;
  detectedAt: number;
}

export interface SignalContext {
  trader: TraderRef;
  detail: TraderDetail | null;
  closedPositions: ClosedPosition[];
  markPrice: number | null;
  depth: DepthSnapshot | null;
  detectedAt: number;
}

export function buildOrderSignal(
  order: LeadOrder,
  transition: {
    action: Action;
    direction: Direction;
    netBefore: number | null;
    netAfter: number | null;
    avgOpenPrice: number | null;
    avgOpenBefore: number | null;
  },
  ctx: SignalContext,
): OrderSignal {
  const notionalUsd = order.executedQty * order.avgPrice;
  const margin = ctx.detail?.marginBalance ?? null;
  const closed = matchClosedPosition(ctx.closedPositions, order, transition.direction);

  // 加仓前相对本轮均价的变动：负数=浮亏；多空方向统一成「赚为正」。
  const avgBefore = transition.avgOpenBefore;
  const pnlPctBefore =
    avgBefore !== null && avgBefore > 0 && ctx.markPrice !== null
      ? transition.direction === "LONG"
        ? (ctx.markPrice - avgBefore) / avgBefore
        : (avgBefore - ctx.markPrice) / avgBefore
      : null;

  const liquidity = assessLiquidity(notionalUsd, order.side, ctx.depth);
  const medianHoldMs = medianHoldingMs(ctx.closedPositions, order.symbol);

  return {
    kind: "order",
    trader: ctx.trader,
    order,
    action: transition.action,
    direction: transition.direction,
    netBefore: transition.netBefore,
    netAfter: transition.netAfter,
    avgOpenPrice: transition.avgOpenPrice,
    notionalUsd,
    marginRatio: margin !== null && margin > 0 ? notionalUsd / margin : null,
    markPrice: ctx.markPrice,
    pnlPctBefore,
    averagingDown: transition.action === "add" && pnlPctBefore !== null && pnlPctBefore <= -0.05,
    liquidity,
    medianHoldMs,
    leverage: closed?.leverage ?? null,
    roi: closed?.roi ?? null,
    holdingMs: closed ? closed.closed - closed.opened : null,
    closedEntryPrice: closed?.avgCost ?? null,
    closedExitPrice: closed?.avgClosePrice ?? null,
    detectedAt: ctx.detectedAt,
  };
}

/**
 * 把减仓订单和已平仓位记录对上（§6.3）。
 * 币安两者时间戳实测毫秒级一致；这里留 2 分钟容差，按时间差取最近一条。
 * 一个仓位分多笔平掉时，多笔订单会匹配到同一条记录，各自仍只显示自己的已实现盈亏。
 */
export function matchClosedPosition(
  closedPositions: ClosedPosition[],
  order: LeadOrder,
  direction: Direction,
): ClosedPosition | null {
  const wantSide = direction === "LONG" ? "Long" : "Short";
  let best: ClosedPosition | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const record of closedPositions) {
    if (record.symbol !== order.symbol || record.side !== wantSide) {
      continue;
    }
    const delta = Math.abs(record.closed - order.orderUpdateTime);
    if (delta <= 120_000 && delta < bestDelta) {
      best = record;
      bestDelta = delta;
    }
  }
  return best;
}

/**
 * 机器渠道用的结构化载荷（WebhookPayload）。
 *
 * 为什么要单独一个函数：保证金倍数、推定持仓、加仓前变动、现价、流动性、延迟
 * 这些值只在 runner 里生成信号时存在，`signal.text` 里只有渲染后的中文，
 * 数据库也不保存它们（`docs/spec.md` §7 只持久化 text）。因此必须在信号生成
 * 处序列化，否则机器渠道只能拿到一段无法解析的中文。
 *
 * 字段名与 NOFX 的 `trader/signalbot.Signal` 一一对应；新增字段时两侧一起改。
 */
export interface WebhookPayload {
  schema: 1;
  source: "lead-trade-radar";
  dedupe_key: string;
  trader: { id: string; portfolio_id: string; label: string };
  action: Action;
  direction: Direction;
  symbol: string;
  base_asset: string;
  quote_asset: string;
  side: string;
  executed_qty: number;
  avg_price: number;
  notional_usd: number;
  net_before: number | null;
  net_after: number | null;
  avg_open_price: number | null;
  margin_ratio: number | null;
  mark_price: number | null;
  pnl_pct_before: number | null;
  averaging_down: boolean;
  liquidity: { level: string; depth_usd: number; share: number; band_pct: number } | null;
  leverage: number | null;
  detected_at: number;
  order_time: number;
  order_update_time: number;
  /** 延迟毫秒：render.ts 里原本只用于文案，这里一并给出供下游过滤。 */
  delay_ms: number;
}

export function buildWebhookPayload(signal: OrderSignal, dedupeKey: string): WebhookPayload {
  const delayMs = Math.max(0, Math.round(signal.detectedAt - signal.order.orderUpdateTime));
  return {
    schema: 1,
    source: "lead-trade-radar",
    dedupe_key: dedupeKey,
    trader: {
      id: signal.trader.id,
      portfolio_id: signal.trader.portfolioId,
      label: signal.trader.label,
    },
    action: signal.action,
    direction: signal.direction,
    symbol: signal.order.symbol,
    base_asset: signal.order.baseAsset,
    quote_asset: signal.order.quoteAsset,
    side: signal.order.side,
    executed_qty: signal.order.executedQty,
    avg_price: signal.order.avgPrice,
    notional_usd: signal.notionalUsd,
    // null 表示账本基线未知；下游必须跳过而不是猜。
    net_before: signal.netBefore,
    net_after: signal.netAfter,
    avg_open_price: signal.avgOpenPrice,
    margin_ratio: signal.marginRatio,
    mark_price: signal.markPrice,
    pnl_pct_before: signal.pnlPctBefore,
    averaging_down: signal.averagingDown,
    liquidity: signal.liquidity
      ? {
          level: signal.liquidity.level,
          depth_usd: signal.liquidity.depthUsd,
          share: signal.liquidity.share,
          band_pct: signal.liquidity.bandPct,
        }
      : null,
    leverage: signal.leverage,
    detected_at: signal.detectedAt,
    order_time: signal.order.orderTime,
    order_update_time: signal.order.orderUpdateTime,
    delay_ms: delayMs,
  };
}
