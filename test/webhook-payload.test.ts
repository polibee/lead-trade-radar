import { describe, expect, it } from "vitest";
import { buildOrderSignal, buildWebhookPayload } from "../src/domain/signal.ts";
import type { LeadOrder, TraderDetail } from "../src/domain/types.ts";

const ORDER: LeadOrder = {
  symbol: "NVDAUSDT",
  baseAsset: "NVDA",
  quoteAsset: "USDT",
  side: "BUY",
  positionSide: "LONG",
  type: "MARKET",
  executedQty: 756.65,
  avgPrice: 143.9142,
  totalPnl: 0,
  orderTime: 1730999900000,
  orderUpdateTime: 1730999988000,
};

const DETAIL = {
  marginBalance: 494_968,
} as unknown as TraderDetail;

const TRADER = { id: "t1", portfolioId: "p1", label: "熬鹰资本" };

function build() {
  const signal = buildOrderSignal(
    ORDER,
    {
      action: "open",
      direction: "LONG",
      netBefore: 0,
      netAfter: 756.65,
      avgOpenPrice: 143.9142,
      avgOpenBefore: null,
    },
    {
      trader: TRADER,
      detail: DETAIL,
      closedPositions: [],
      markPrice: 144.6,
      depth: {
        bids: [[143.9, 3000]],
        asks: [[144.0, 3000]],
      },
      detectedAt: 1731000110000,
    },
  );
  return buildWebhookPayload(signal, "NVDAUSDT|BUY|LONG|1730999900000|756.65|143.9142");
}

describe("WebhookPayload", () => {
  it("携带渲染文案之外的机器字段", () => {
    const payload = build();

    expect(payload.schema).toBe(1);
    expect(payload.source).toBe("lead-trade-radar");
    expect(payload.action).toBe("open");
    expect(payload.direction).toBe("LONG");
    expect(payload.symbol).toBe("NVDAUSDT");
    expect(payload.executed_qty).toBe(756.65);
    expect(payload.avg_price).toBe(143.9142);
    expect(payload.trader.label).toBe("熬鹰资本");
  });

  it("带上保证金倍数、推定持仓、现价与延迟", () => {
    const payload = build();

    // 名义额 / 保证金余额
    expect(payload.margin_ratio).not.toBeNull();
    expect(payload.margin_ratio!).toBeCloseTo((756.65 * 143.9142) / 494_968, 6);
    expect(payload.net_after).toBe(756.65);
    expect(payload.mark_price).toBe(144.6);
    // detectedAt - orderUpdateTime
    expect(payload.delay_ms).toBe(122_000);
    expect(payload.order_time).toBe(1730999900000);
    expect(payload.order_update_time).toBe(1730999988000);
  });

  it("带上流动性评估，NOFX 自身没有盘口数据", () => {
    const payload = build();
    expect(payload.liquidity).not.toBeNull();
    expect(payload.liquidity!.band_pct).toBeCloseTo(0.001, 9);
    expect(["good", "fair", "poor"]).toContain(payload.liquidity!.level);
    expect(payload.liquidity!.depth_usd).toBeGreaterThan(0);
    expect(payload.liquidity!.share).toBeGreaterThan(0);
  });

  it("基线未知时保留 null，而不是编成 0", () => {
    const signal = buildOrderSignal(
      ORDER,
      {
        action: "add",
        direction: "LONG",
        netBefore: null,
        netAfter: null,
        avgOpenPrice: null,
        avgOpenBefore: null,
      },
      {
        trader: TRADER,
        detail: null,
        closedPositions: [],
        markPrice: null,
        depth: null,
        detectedAt: 1731000110000,
      },
    );
    const payload = buildWebhookPayload(signal, "k");
    expect(payload.net_before).toBeNull();
    expect(payload.net_after).toBeNull();
    expect(payload.margin_ratio).toBeNull();
    expect(payload.liquidity).toBeNull();
  });

  it("加仓方向的浮亏标记会传递下去", () => {
    const signal = buildOrderSignal(
      ORDER,
      {
        action: "add",
        direction: "LONG",
        netBefore: 100,
        netAfter: 200,
        avgOpenPrice: 150,
        // 均价 150、现价 144.6 => 浮亏约 3.6%
        avgOpenBefore: 150,
      },
      {
        trader: TRADER,
        detail: DETAIL,
        closedPositions: [],
        markPrice: 144.6,
        depth: null,
        detectedAt: 1731000110000,
      },
    );
    const payload = buildWebhookPayload(signal, "k");
    expect(payload.pnl_pct_before).not.toBeNull();
    expect(payload.pnl_pct_before!).toBeLessThan(0);
    expect(payload.averaging_down).toBe(false); // 未达到 -5% 阈值
  });
});
