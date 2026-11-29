/**
 * 单个带单员的轮询编排（docs/spec.md §5–§9）。
 *
 * 一轮：detail / 平仓记录 / 订单增量 → 账本 → 信号入库 → 发 outbox。
 * 任何一步失败都不推进 lastSeen，下一轮会重新覆盖同一窗口，不会漏单。
 */

import type { BapiClient } from "../adapters/binance/bapi.ts";
import { NotifierError, type Notifier } from "../adapters/notify/notifier.ts";
import type { SignalRow, Store } from "../adapters/sqlite/store.ts";
import type { TraderConfig } from "../config/config.ts";
import { applyAnchor, applyOrder, createLedger, type Ledger } from "../domain/ledger.ts";
import { orderBaseKey, orderDedupeKey } from "../domain/order.ts";
import { renderOrderSignal, renderTweetDigest, fmtTime } from "../domain/render.ts";
import { buildOrderSignal, buildWebhookPayload, type TraderRef } from "../domain/signal.ts";
import { isSlotOpened, readSlots, renderSlotOpened } from "../domain/slots.ts";
import { compareTweetIds, eligibleTweets, newestTweetId, newTweetsSince, type TweetSource } from "../domain/tweet.ts";
import type { ClosedPosition, LeadOrder, TraderDetail, TransferRecord } from "../domain/types.ts";
import type { DepthSnapshot } from "../domain/followability.ts";

export type { Notifier };

export interface RunnerDeps {
  store: Store;
  client: BapiClient;
  /** 已启用的推送渠道；空数组等价于 shadow 模式。 */
  notifiers: Notifier[];
  push: boolean;
  bootstrapDays: number;
  now: () => number;
  log: (message: string, extra?: Record<string, unknown>) => void;
  /** 现价；只用于「摊平/浮亏」提示，失败不影响信号。 */
  priceOf?: (symbol: string) => Promise<number | null>;
  /** 盘口深度；只用于流动性提示，失败不影响信号。 */
  depthOf?: (symbol: string) => Promise<DepthSnapshot | null>;
  /** X 推文数据源；失败只记日志，不影响信号送达。 */
  tweetSource?: TweetSource | null;
}

const OVERLAP_MS = 120_000;
const BOOTSTRAP_SILENT = -1;
/** 连续失败到这个次数才告警，避免一两次抖动刷屏。 */
const FAILURE_ALERT_THRESHOLD = 3;
/** 推文接口失败后的重试间隔：避免每轮都打第三方接口。 */
const TWEET_RETRY_MS = 5 * 60_000;
/** 触发补推 X 推文的信号动作；告警和推文自身不触发。 */
const TRIGGER_ACTIONS = new Set(["open", "add", "reduce", "close", "transfer"]);
/** 单次推送推文条数上限的默认值（配置里没写时）。 */
const DEFAULT_MAX_TWEETS = 10;

export class TraderRunner {
  readonly ref: TraderRef;
  private readonly trader: TraderConfig;
  private lastDetail: TraderDetail | null = null;
  private lastStatus: string | null = null;
  private lastPushError: string | null = null;
  /** 推文接口失败后的冷却截止时间。 */
  private tweetRetryAt = 0;

  constructor(
    private readonly deps: RunnerDeps,
    trader: TraderConfig,
  ) {
    this.trader = trader;
    this.ref = { id: trader.id, portfolioId: trader.portfolioId, label: trader.label };
  }

  /** 真实推送：push 打开且至少配置了一个渠道。 */
  private get canPush(): boolean {
    return this.deps.push && this.deps.notifiers.length > 0;
  }

  /** 首次启动：回补历史订单建账本，静默入库，不推送。 */
  async bootstrapIfNeeded(): Promise<void> {
    const { store, client, now, log } = this.deps;
    const existing = store.getTrader(this.trader.id);
    if (existing?.bootstrapDone && existing.portfolioId === this.trader.portfolioId) {
      return;
    }

    const startedAt = now();
    log("bootstrap 开始", { trader: this.trader.id, days: this.deps.bootstrapDays });

    const detail = await client.fetchDetail(this.trader.portfolioId);
    this.lastDetail = detail;
    this.lastStatus = detail.status;

    const closed = await client.fetchClosedPositions(this.trader.portfolioId, 3);
    store.upsertClosedPositions(this.trader.id, closed);
    log("bootstrap 平仓记录", { trader: this.trader.id, count: closed.length });

    const ledger = createLedger();
    for (const record of [...closed].sort((a, b) => a.closed - b.closed)) {
      applyAnchor(ledger, record);
    }

    const start = startedAt - this.deps.bootstrapDays * 86_400_000;
    const orders = await client.fetchOrders(this.trader.portfolioId, start, startedAt);
    const sorted = [...orders].sort((a, b) => a.orderUpdateTime - b.orderUpdateTime || a.orderTime - b.orderTime);
    store.transaction(() => {
      for (const order of sorted) {
        store.insertOrder(this.trader.id, orderDedupeKey(order), order, BOOTSTRAP_SILENT);
        applyOrder(ledger, order);
        store.putOrderSnapshot(this.trader.id, orderBaseKey(order), {
          fingerprint: orderDedupeKey(order),
          executedQty: order.executedQty,
          avgPrice: order.avgPrice,
          totalPnl: order.totalPnl,
        });
      }
      store.saveLedger(this.trader.id, ledger);
    });

    // 历史资金划转静默入库，避免首轮刷屏。
    const transfers = await client.fetchTransfers(this.trader.portfolioId).catch(() => [] as TransferRecord[]);
    for (const transfer of transfers) {
      store.insertSignal({
        traderId: this.trader.id,
        dedupeKey: transferKey(transfer),
        action: "transfer",
        text: renderTransfer(this.trader.label, transfer),
        createdAt: transfer.time,
        sentAt: transfer.time,
        messageId: null,
      });
    }

    const lastSeen = sorted.length > 0 ? Math.max(...sorted.map((o) => o.orderUpdateTime)) : startedAt - 60_000;
    store.upsertTrader({
      id: this.trader.id,
      portfolioId: this.trader.portfolioId,
      label: this.trader.label,
      lastSeenMs: lastSeen,
      bootstrapDone: true,
      disabledReason: null,
    });
    log("bootstrap 完成", { trader: this.trader.id, orders: sorted.length, lastSeen });
  }

  /** 把游标推到当前，确保正式轮询不会补拉更早的订单（保留 120s 重叠用于补查迟到订单）。 */
  alignCursorToNow(): void {
    const { store, now, log } = this.deps;
    const trader = store.getTrader(this.trader.id);
    if (!trader?.bootstrapDone) {
      return;
    }
    const target = now();
    store.upsertTrader({ ...trader, lastSeenMs: target });
    log("游标对齐当前时刻", { trader: this.trader.id, lastSeen: target });
  }

  /** 跑一轮，返回本轮新产生的信号文本（便于 CLI 预览）。 */
  async cycle(): Promise<string[]> {
    const { store, client, now, log, push } = this.deps;
    const traderId = this.trader.id;
    const emitted: string[] = [];

    const trader = store.getTrader(traderId);
    if (!trader?.bootstrapDone) {
      throw new Error(`交易员 ${traderId} 还没 bootstrap`);
    }

    const detail = await client.fetchDetail(this.trader.portfolioId);
    this.lastDetail = detail;
    if (this.lastStatus !== null && this.lastStatus !== detail.status) {
      this.emitAlert(`⚠️ ${this.trader.label} 状态变化：${this.lastStatus} → ${detail.status}`, `status|${detail.status}`);
    }
    this.lastStatus = detail.status;
    this.checkSlots(detail);

    const closed = await client.fetchClosedPositions(this.trader.portfolioId, 2);
    store.upsertClosedPositions(traderId, closed);
    const recentClosed = store.listClosedPositions(traderId, 100);

    const ledger = store.loadLedger(traderId);

    const detectedAt = now();
    const orders = await client.fetchOrders(this.trader.portfolioId, trader.lastSeenMs - OVERLAP_MS, detectedAt);
    const fresh = orders
      .filter((order) => !store.hasOrder(traderId, orderDedupeKey(order)))
      .sort((a, b) => a.orderUpdateTime - b.orderUpdateTime || a.orderTime - b.orderTime);

    // 按归组键分组：同一毫秒可能有多笔独立委托，补量必须按「组内哪一笔旧快照消失了」判断。
    const groups = new Map<string, LeadOrder[]>();
    for (const order of orders) {
      const base = orderBaseKey(order);
      const list = groups.get(base);
      if (list) {
        list.push(order);
      } else {
        groups.set(base, [order]);
      }
    }
    const freshKeys = new Set(fresh.map((order) => orderDedupeKey(order)));

    // 现价与盘口只用于「摊平 / 流动性 / 短线」提示；拿不到就不显示，不阻塞信号。
    const prices = new Map<string, number>();
    const depths = new Map<string, DepthSnapshot>();
    if (fresh.length > 0) {
      const symbols = [...new Set(fresh.map((order) => order.symbol))];
      await Promise.all(
        symbols.map(async (symbol) => {
          if (this.deps.priceOf) {
            try {
              const price = await this.deps.priceOf(symbol);
              if (price !== null && Number.isFinite(price) && price > 0) {
                prices.set(symbol, price);
              }
            } catch {
              // 忽略
            }
          }
          if (this.deps.depthOf) {
            try {
              const depth = await this.deps.depthOf(symbol);
              if (depth) {
                depths.set(symbol, depth);
              }
            } catch {
              // 忽略
            }
          }
        }),
      );
    }

    store.transaction(() => {
      for (const [base, group] of groups) {
        const groupFresh = group.filter((order) => freshKeys.has(orderDedupeKey(order)));
        if (groupFresh.length === 0) {
          continue;
        }

        const snapshots = store.listOrderSnapshots(traderId, base);
        const groupKeys = new Set(group.map((order) => orderDedupeKey(order)));
        // 本轮消失的旧快照 = 候选的「同一委托补量」。
        const missing = snapshots.filter((snapshot) => !groupKeys.has(snapshot.fingerprint));
        const grownFrom =
          group.length === snapshots.length && groupFresh.length === 1 && missing.length === 1
            ? missing[0]!
            : null;

        for (const order of groupFresh) {
          let applied = order;
          let deltaQty = order.executedQty;

          if (grownFrom) {
            deltaQty = order.executedQty - grownFrom.executedQty;
            if (deltaQty > 1e-9) {
              const deltaNotional = order.executedQty * order.avgPrice - grownFrom.executedQty * grownFrom.avgPrice;
              applied = {
                ...order,
                executedQty: deltaQty,
                avgPrice: deltaNotional / deltaQty,
                totalPnl: order.totalPnl - grownFrom.totalPnl,
              };
            }
          }

          if (deltaQty > 1e-9) {
            const transition = applyOrder(ledger, applied);
            const signal = buildOrderSignal(applied, transition, {
              trader: this.ref,
              detail: this.lastDetail,
              closedPositions: recentClosed,
              markPrice: prices.get(order.symbol) ?? null,
              depth: depths.get(order.symbol) ?? null,
              detectedAt,
            });
            const text = renderOrderSignal(signal);
            const dedupeKey = orderDedupeKey(order);
            // 结构化载荷必须在这里生成：保证金倍数、推定持仓、流动性、延迟
            // 只在这个作用域里存在，signal.text 里只有中文。
            const payload = JSON.stringify(buildWebhookPayload(signal, dedupeKey));
            // 先写 outbox 再写订单：即使进程在两条写入之间被杀，事务回滚后下一轮会重做。
            const inserted = store.insertSignal({
              traderId,
              dedupeKey,
              action: signal.action,
              text,
              payload,
              createdAt: detectedAt,
              // shadow 模式下标记成“已处理”，避免将来打开推送时把历史信号一次性补发。
              sentAt: push ? null : detectedAt,
              messageId: null,
            });
            if (inserted) {
              emitted.push(text);
              log("signal", { trader: traderId, action: signal.action, symbol: order.symbol, qty: deltaQty });
            }
          }

          store.insertOrder(traderId, orderDedupeKey(order), order, detectedAt);
          if (grownFrom) {
            store.deleteOrderSnapshot(traderId, grownFrom.fingerprint);
          }
          store.putOrderSnapshot(traderId, base, {
            fingerprint: orderDedupeKey(order),
            executedQty: order.executedQty,
            avgPrice: order.avgPrice,
            totalPnl: order.totalPnl,
          });
        }

        // 升级前已在 lead_order、但还没有快照的订单补一份，下一轮才不会误判成补量。
        for (const order of group) {
          const key = orderDedupeKey(order);
          if (freshKeys.has(key)) continue;
          if (snapshots.some((snapshot) => snapshot.fingerprint === key)) continue;
          store.putOrderSnapshot(traderId, base, {
            fingerprint: key,
            executedQty: order.executedQty,
            avgPrice: order.avgPrice,
            totalPnl: order.totalPnl,
          });
        }
      }
      // 订单先应用、锚点后校准：同一轮里平仓订单不会被锚点提前抹掉，
      // 漏单造成的漂移也能被同轮的平仓记录修正。
      for (const record of [...closed].sort((a, b) => a.closed - b.closed)) {
        applyAnchor(ledger, record);
      }
      store.saveLedger(traderId, ledger);
    });

    // 资金划转（提现/入金）也是风险信号；拉取失败不影响订单信号。
    const transfers = await client.fetchTransfers(this.trader.portfolioId).catch(() => [] as TransferRecord[]);
    const openPositions: PositionSummary[] = [...ledger.values()]
      .filter((state) => Math.abs(state.netQty) > 1e-6)
      .map((state) => ({
        symbol: state.symbol,
        direction: state.direction,
        netQty: state.netQty,
        avgOpenPrice: state.avgOpenPrice,
      }));
    store.transaction(() => {
      for (const transfer of transfers) {
        const key = transferKey(transfer);
        const text = renderTransfer(this.trader.label, transfer, openPositions);
        if (
          store.insertSignal({
            traderId,
            dedupeKey: key,
            action: "transfer",
            text,
            createdAt: detectedAt,
            sentAt: push ? null : detectedAt,
            messageId: null,
          })
        ) {
          emitted.push(text);
        }
      }
    });

    if (orders.length > 0) {
      const lastSeen = Math.max(trader.lastSeenMs, ...orders.map((o) => o.orderUpdateTime));
      store.upsertTrader({ ...trader, lastSeenMs: lastSeen });
    }

    // 从连续失败里恢复：补一条恢复通知，避免「信号中断」告警后一直悬着。
    const recoveredAt = now();
    const health = store.getHealth(traderId);
    if (health.failures >= FAILURE_ALERT_THRESHOLD) {
      const downMinutes =
        health.lastOkAt === null ? null : Math.max(1, Math.round((recoveredAt - health.lastOkAt) / 60_000));
      const previous = health.lastError ? `\n上次错误：${health.lastError.slice(0, 200)}` : "";
      this.emitAlert(
        `✅ ${this.trader.label} 拉取已恢复${downMinutes === null ? "" : `（中断约 ${downMinutes} 分钟）`}${previous}`,
        `health|recovered|${health.lastOkAt ?? 0}`,
      );
    }

    if (this.canPush) {
      await this.flushOutbox();
      await this.pushDueTweets();
    }

    store.setHealth({ traderId, failures: 0, lastOkAt: recoveredAt, lastError: this.lastPushError });
    return emitted;
  }

  /** 带单项目关闭等永久故障：停止监控并确保告警只发一次。 */
  async disable(reason: string): Promise<void> {
    const { store, log } = this.deps;
    const health = store.getHealth(this.trader.id);
    store.setHealth({
      traderId: this.trader.id,
      failures: health.failures,
      lastOkAt: health.lastOkAt,
      lastError: reason,
    });
    store.setTraderDisabled(this.trader.id, reason);
    // 稳定键：重启后重复 insert 会被忽略，不会每 5 秒刷一条告警。
    this.emitAlert(`🛑 ${this.trader.label} 已停止监控：${reason}`, "disabled");
    log("停止监控", { trader: this.trader.id, reason });
    if (this.canPush) {
      await this.flushOutbox();
    }
  }

  /**
   * 发件箱：按渠道各自补发。
   *
   * 每个渠道有独立的待发队列和送达记录：Telegram 成功、飞书失败时，
   * 下一轮只重试飞书，不会让 Telegram 收到重复消息。
   * 某渠道的瞬时错误只阻塞它自己的队列，不影响其他渠道继续发。
   * 返回本轮「至少送达一个渠道」的行，用于触发补推 X 推文。
   */
  async flushOutbox(): Promise<SignalRow[]> {
    const { store, now, log } = this.deps;
    const delivered = new Map<string, SignalRow>();
    const settled = new Map<string, SignalRow>();
    const messageIds = new Map<string, number | null>();
    if (!this.canPush) {
      return [];
    }

    const watermarks = new Map<string, number>();
    for (const notifier of this.deps.notifiers) {
      watermarks.set(notifier.channel, store.registerChannel(notifier.channel, now()));
      const pending = store.listPendingForChannel(notifier.channel, 50);
      for (const row of pending) {
        const key = `${row.traderId}\u0000${row.dedupeKey}`;
        try {
          const result = await notifier.sendMessage(row.text, row.payload ?? undefined);
          store.markChannelSent(row.traderId, row.dedupeKey, notifier.channel, now(), result.messageId);
          settled.set(key, row);
          delivered.set(key, row);
          if (result.messageId !== null) {
            messageIds.set(key, result.messageId);
          }
          this.lastPushError = null;
        } catch (error) {
          this.lastPushError = String(error);
          if (error instanceof NotifierError && error.permanent) {
            // 永久错误（chat_id 错、被踢、签名错、文本超长）不能堵住队列：丢弃并继续。
            store.markChannelDropped(row.traderId, row.dedupeKey, notifier.channel, String(error));
            settled.set(key, row);
            log("永久发送失败，已跳过", {
              trader: row.traderId,
              channel: notifier.channel,
              error: String(error),
            });
            continue;
          }
          log("发送失败，留在 outbox", {
            trader: row.traderId,
            channel: notifier.channel,
            error: String(error),
          });
          break;
        }
      }
    }

    // 所有渠道都有结果（送达或永久丢弃）后才落定 signal.sent_at，供 stats 与排障使用。
    for (const [key, row] of settled) {
      // 只要求「信号产生时已存在的渠道」都有结果：新接入的渠道不倒查历史。
      const expected = [...watermarks.values()].filter((registeredAt) => registeredAt <= row.createdAt).length;
      store.promoteSignalIfComplete(
        row.traderId,
        row.dedupeKey,
        now(),
        Math.max(1, expected),
        messageIds.get(key) ?? null,
      );
    }

    const sent = [...delivered.values()];
    // 只有交易信号真正送达才补推文；健康告警、推文自身都不触发。
    // 按 trader 标记而不是只看自己：多交易员时别的 runner 可能先 flush 走我的信号。
    if (sent.length > 0) {
      const due = new Set(sent.filter((row) => TRIGGER_ACTIONS.has(row.action)).map((row) => row.traderId));
      for (const traderId of due) {
        store.markTweetsPending(traderId, now());
      }
    }
    return sent;
  }

  /**
   * 信号推送成功后，补推他 X 上「上次之后」的新推文（docs/spec.md §6.1）。
   * 首次运行只建立基线，不补历史；拉取失败保留 pending_since，冷却后重试。
   */
  private async pushDueTweets(): Promise<void> {
    const { store, now, log, tweetSource } = this.deps;
    const handle = this.trader.xHandle;
    if (!handle || !tweetSource || !this.canPush) {
      return;
    }
    const traderId = this.trader.id;
    const state = store.getTweetState(traderId);
    if (state.lastTweetId !== null && state.pendingSince === null) {
      return;
    }
    const at = now();
    if (at < this.tweetRetryAt) {
      return;
    }

    try {
      const all = await tweetSource.fetchRecentTweets(handle);
      const newest = newestTweetId(all);
      if (newest === null) {
        store.saveTweetState(traderId, { lastTweetId: state.lastTweetId, pendingSince: null });
        return;
      }

      // 首次运行：把游标对齐到当前最新一条，避免部署时一次性补发历史。
      if (state.lastTweetId === null) {
        store.saveTweetState(traderId, { lastTweetId: newest, pendingSince: null });
        log("推文基线已建立", { trader: traderId, handle, newest });
        return;
      }

      // 接口返回的推文可能比本地游标旧（缓存/重放），游标只前进不后退。
      const nextCursor = compareTweetIds(newest, state.lastTweetId) > 0 ? newest : state.lastTweetId;
      const { selected, skipped } = newTweetsSince(
        eligibleTweets(all, handle),
        state.lastTweetId,
        this.trader.xMaxTweetsPerPush ?? DEFAULT_MAX_TWEETS,
      );

      if (selected.length === 0) {
        store.saveTweetState(traderId, { lastTweetId: nextCursor, pendingSince: null });
        return;
      }

      const messages = renderTweetDigest({ label: this.trader.label, handle, tweets: selected });
      store.transaction(() => {
        for (const message of messages) {
          const first = message.tweets[0]!;
          const last = message.tweets[message.tweets.length - 1]!;
          store.insertSignal({
            traderId,
            dedupeKey: `tweet|${first.id}-${last.id}`,
            action: "tweet",
            text: message.text,
            createdAt: now(),
            sentAt: null,
            messageId: null,
          });
        }
        store.saveTweetState(traderId, { lastTweetId: nextCursor, pendingSince: null });
      });
      this.tweetRetryAt = 0;
      log("推文入队", { trader: traderId, handle, count: selected.length, skipped, messages: messages.length });

      // 推文排在信号之后：这里再 flush 一次，保证顺序且复用同一套失败重试。
      await this.flushOutbox();
    } catch (error) {
      this.tweetRetryAt = now() + TWEET_RETRY_MS;
      log("推文拉取失败，稍后重试", { trader: traderId, handle, error: describeError(error) });
    }
  }

  /**
   * 跟单席位提醒（docs/spec.md §6.2）：只在「上次满员、这次有空位」时推一条。
   *
   * 去重键带检测时间：同一个空位不会因为后续轮询重复提醒（状态已落库，
   * 下次 previous 不再满员），但「满员 → 空出」再来一次时会重新提醒。
   * 只用 current/max 做键不够——两次空出可能都是 999/1000，会被误判成重复。
   */
  private checkSlots(detail: TraderDetail): void {
    const { store, now, log } = this.deps;
    const reading = readSlots(detail.currentCopyCount, detail.maxCopyCount);
    if (reading.remaining === null) {
      return;
    }
    const previous = store.getSlotState(this.trader.id);
    const at = now();
    if (isSlotOpened(previous.remaining, reading.remaining)) {
      const text = renderSlotOpened({
        label: this.trader.label,
        reading,
        at: fmtTime(at),
      });
      this.emitAlert(text, `slot|${reading.current}-${reading.max}|${at}`);
      log("跟单位置空出", {
        trader: this.trader.id,
        remaining: reading.remaining,
        current: reading.current,
        max: reading.max,
      });
    }
    store.saveSlotState(
      this.trader.id,
      { remaining: reading.remaining, currentCount: reading.current, maxCount: reading.max },
      at,
    );
  }

  private emitAlert(text: string, key: string): void {
    const { store, now, push } = this.deps;
    const at = now();
    store.insertSignal({
      traderId: this.trader.id,
      dedupeKey: `alert|${key}`,
      action: "alert",
      text,
      createdAt: at,
      sentAt: push ? null : at,
      messageId: null,
    });
  }

  /** 轮询失败时调用：累计失败次数，连续 3 次发一次告警，并把 outbox 里积压的消息发掉。 */
  async reportFailure(error: unknown): Promise<void> {
    const { store, now, log } = this.deps;
    const health = store.getHealth(this.trader.id);
    const failures = health.failures + 1;
    const described = describeError(error);
    store.setHealth({
      traderId: this.trader.id,
      failures,
      lastOkAt: health.lastOkAt,
      lastError: described,
    });
    log("轮询失败", { trader: this.trader.id, failures, error: described });
    if (failures === FAILURE_ALERT_THRESHOLD) {
      this.emitAlert(
        `⚠️ ${this.trader.label} 连续 ${FAILURE_ALERT_THRESHOLD} 次拉取失败，信号可能中断\n${described.slice(0, 300)}`,
        `health|${now()}`,
      );
    }
    // 币安挂了不影响推送；告警不该等到恢复后才发。
    if (this.canPush) {
      await this.flushOutbox();
    }
  }
}

function transferKey(transfer: TransferRecord): string {
  return `transfer|${transfer.time}|${transfer.coin}|${transfer.amount}|${transfer.transType}`;
}

export interface PositionSummary {
  symbol: string;
  direction: "LONG" | "SHORT";
  netQty: number;
  avgOpenPrice: number;
}

export function renderTransfer(
  label: string,
  transfer: TransferRecord,
  positions: PositionSummary[] = [],
): string {
  const withdraw = transfer.transType.includes("WITHDRAW");
  const directionText = withdraw ? "转出" : "转入";
  const from = withdraw ? "带单账户" : "现货账户";
  const to = withdraw ? "现货账户" : "带单账户";
  const amount = formatAmount(transfer.amount);

  const holding = positions.filter((position) => Math.abs(position.netQty) > 1e-6);
  if (holding.length === 0) {
    return `💸 ${label} 资金${directionText} ${amount} ${transfer.coin}\n${from} → ${to}`;
  }

  const positionText = holding
    .slice(0, 3)
    .map(
      (position) =>
        `${position.symbol} ${position.direction === "LONG" ? "多" : "空"} ${formatQty(position.netQty)}（成本 ${formatUsd(position.netQty * position.avgOpenPrice)}）`,
    )
    .join("；");
  const explain = withdraw
    ? "缓冲变薄、相对敞口变大；同样的仓位，你的强平距离比他更近。"
    : "他补保证金能扛，跟随者没有这一步；同样的仓位，你会更早被强平。";

  return [
    `⚠️ ${label} · 持仓中${withdraw ? "提取保证金" : "补保证金"}`,
    `${directionText} ${amount} ${transfer.coin}（${from} → ${to}）`,
    `当前推定持仓：${positionText}`,
    explain,
  ].join("\n");
}

function formatAmount(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function formatQty(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 4 });
}

function formatUsd(value: number): string {
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

/**
 * undici 的 `TypeError: fetch failed` 把真实原因藏在 cause 里（代理拒绝、DNS、TLS 等），
 * 直接 String(error) 只剩一句无法排查的 “fetch failed”。这里沿 cause 链展开，
 * 让告警和日志能直接看到 ECONNREFUSED / ENOTFOUND / 证书错误。
 */
export function describeError(error: unknown, maxDepth = 5): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < maxDepth && current != null; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const text = formatError(current);
    if (text && !parts.includes(text)) {
      parts.push(text);
    }
    current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined;
  }
  return parts.length > 0 ? parts.join(" <- ") : String(error);
}

function formatError(error: unknown): string {
  if (error instanceof AggregateError) {
    const inner = error.errors.map(formatError).filter(Boolean).join("；");
    const head = error.message ? `${error.name}: ${error.message}` : error.name;
    return inner ? `${head}（${inner}）` : head;
  }
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    const head = error.message ? `${error.name}: ${error.message}` : error.name;
    return code && !head.includes(code) ? `${head} [${code}]` : head;
  }
  return String(error);
}
