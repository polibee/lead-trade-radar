import { describe, expect, it } from "vitest";
import { isSlotOpened, readSlots, renderSlotOpened } from "../src/domain/slots.ts";

describe("跟单席位", () => {
  it("剩余名额 = 上限 - 当前人数", () => {
    expect(readSlots(1000, 1000)).toEqual({ remaining: 0, current: 1000, max: 1000 });
    expect(readSlots(997, 1000)).toEqual({ remaining: 3, current: 997, max: 1000 });
  });

  it("current 超过 max（缓存/并发）时剩余数不为负", () => {
    expect(readSlots(1002, 1000).remaining).toBe(0);
  });

  it("缺字段或上限非正时无法判断，不当作 0", () => {
    expect(readSlots(null, 1000).remaining).toBeNull();
    expect(readSlots(1000, null).remaining).toBeNull();
    expect(readSlots(null, null).remaining).toBeNull();
    expect(readSlots(10, 0).remaining).toBeNull();
    expect(readSlots(Number.NaN, 1000).remaining).toBeNull();
  });

  it("只有「上次满员、这次有空位」才提醒", () => {
    expect(isSlotOpened(0, 1)).toBe(true);
    expect(isSlotOpened(0, 5)).toBe(true);
    // 首次运行不提醒
    expect(isSlotOpened(null, 3)).toBe(false);
    // 之前就有空位：不是新腾出来的
    expect(isSlotOpened(2, 3)).toBe(false);
    // 仍然满员 / 无法判断
    expect(isSlotOpened(0, 0)).toBe(false);
    expect(isSlotOpened(0, null)).toBe(false);
    expect(isSlotOpened(null, null)).toBe(false);
  });

  it("提醒文案包含剩余数与「可能已被抢完」的风险提示", () => {
    const text = renderSlotOpened({
      label: "熬鹰资本",
      reading: { remaining: 2, current: 998, max: 1000 },
      at: "2026-11-17 09:30:00",
    });
    expect(text).toContain("熬鹰资本");
    expect(text).toContain("剩余 2 个");
    expect(text).toContain("998/1000");
    expect(text).toContain("2026-11-17 09:30:00");
    expect(text).toContain("可能已被抢完");
  });
});
