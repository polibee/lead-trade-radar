/**
 * 常驻入口：systemd 用户服务调用。
 *
 * 环境变量：
 * - CONFIG_PATH  默认 <项目根>/config/traders.yaml
 * - DB_PATH      默认 <项目根>/var/radar.sqlite
 * - TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID  配了才启用 Telegram 渠道
 * - FEISHU_WEBHOOK_URL / FEISHU_SECRET     配了才启用飞书渠道（secret 仅在开启签名校验时需要）
 * - NOFX_WEBHOOK_URL / NOFX_WEBHOOK_TOKEN  配了才启用 NOFX 结构化 webhook 渠道
 *   （NOFX_WEBHOOK_SECRET 可选，配了会带 X-Signal-Signature 做 HMAC 校验）
 * - RADAR_PUSH   1/0，覆盖配置里的 push（便于临时打开）
 *
 * push=true 时至少要有一个渠道，否则启动即失败：避免以为在推送、实际什么都没发。
 */

import { fileURLToPath } from "node:url";
import { BapiClient, BapiError } from "../adapters/binance/bapi.ts";
import { createDepthFetcher, createMarkPriceFetcher } from "../adapters/binance/market.ts";
import { FeishuClient } from "../adapters/feishu/client.ts";
import type { Notifier } from "../adapters/notify/notifier.ts";
import { Store } from "../adapters/sqlite/store.ts";
import { TelegramClient } from "../adapters/telegram/client.ts";
import { NoFXWebhookClient } from "../adapters/webhook/client.ts";
import { FxTwitterClient } from "../adapters/x/client.ts";
import { TraderRunner } from "../app/runner.ts";
import { loadConfig, pollMsOf, type TraderConfig } from "../config/config.ts";

const ROOT = process.env.RADAR_ROOT ?? fileURLToPath(new URL("../..", import.meta.url));
const configPath = process.env.CONFIG_PATH ?? `${ROOT}/config/traders.yaml`;
const dbPath = process.env.DB_PATH ?? `${ROOT}/var/radar.sqlite`;

const config = loadConfig(configPath);
const push = process.env.RADAR_PUSH === "1" ? true : process.env.RADAR_PUSH === "0" ? false : config.push;

const store = new Store(dbPath);
const client = new BapiClient({ fetch });
const priceOf = createMarkPriceFetcher(fetch);
const depthOf = createDepthFetcher(fetch);
const tweetSource = new FxTwitterClient({ fetch });

// 渠道按环境变量独立启用：两个都配就都推，只配一个就只推一个。
const notifiers: Notifier[] = [];
if (push) {
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    notifiers.push(
      new TelegramClient({
        token: process.env.TELEGRAM_BOT_TOKEN,
        chatId: process.env.TELEGRAM_CHAT_ID,
        fetch,
      }),
    );
  }
  if (process.env.FEISHU_WEBHOOK_URL) {
    notifiers.push(
      new FeishuClient({
        webhookUrl: process.env.FEISHU_WEBHOOK_URL,
        secret: process.env.FEISHU_SECRET,
        fetch,
      }),
    );
  }
  // NOFX 渠道是唯一的结构化消费者；它的 token 必填，否则 NOFX 会 401。
  if (process.env.NOFX_WEBHOOK_URL && process.env.NOFX_WEBHOOK_TOKEN) {
    notifiers.push(
      new NoFXWebhookClient({
        url: process.env.NOFX_WEBHOOK_URL,
        token: process.env.NOFX_WEBHOOK_TOKEN,
        secret: process.env.NOFX_WEBHOOK_SECRET,
        fetchImpl: fetch,
      }),
    );
  }
}

if (push && notifiers.length === 0) {
  throw new Error(
    "push=true 但没有配置任何推送渠道：需要 TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID，或 FEISHU_WEBHOOK_URL，或 NOFX_WEBHOOK_URL + NOFX_WEBHOOK_TOKEN",
  );
}

// 启动时（任何信号产生之前）登记渠道水位线：新渠道不会补发接入前的历史信号。
for (const notifier of notifiers) {
  store.registerChannel(notifier.channel, Date.now());
}

const log = (message: string, extra: Record<string, unknown> = {}) => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), message, ...extra }));
};

// 只打渠道名：飞书 webhook URL 和 Telegram token 都是凭据，不能进日志。
log("推送渠道", { channels: notifiers.map((notifier) => notifier.channel) });

const enabledTraders = config.traders
  .filter((trader) => trader.enabled)
  .filter((trader) => {
    const row = store.getTrader(trader.id);
    if (row?.disabledReason) {
      log("跳过已停止的项目", { trader: trader.id, reason: row.disabledReason });
      return false;
    }
    return true;
  });
const runners = enabledTraders.map((trader) => makeRunner(trader, { push, notifiers }));

function makeRunner(
  trader: TraderConfig,
  options: { push: boolean; notifiers: Notifier[] },
): TraderRunner {
  return new TraderRunner(
    {
      store,
      client,
      notifiers: options.notifiers,
      push: options.push,
      bootstrapDays: config.bootstrapDays,
      now: Date.now,
      log,
      priceOf,
      depthOf,
      tweetSource,
    },
    trader,
  );
}

const timers = new Map<string, NodeJS.Timeout>();
let keepalive: NodeJS.Timeout | null = null;
let stopping = false;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isProjectClosed(error: unknown): boolean {
  return error instanceof BapiError && error.code === "11012030";
}

async function startTrader(runner: TraderRunner, trader: TraderConfig, index: number): Promise<void> {
  const interval = pollMsOf(config, trader);
  // 多人时错开首轮，避免同时打接口。
  await sleep(index * Math.min(5_000, interval / 4));

  // bootstrap 失败不退出进程：单人失败不能影响其他人，systemd 也不会进 crash loop。
  while (!stopping) {
    try {
      await runner.bootstrapIfNeeded();
      break;
    } catch (error) {
      await runner.reportFailure(error);
      // 带单项目已关闭：重试没有意义，告警后停止该交易员。
      if (isProjectClosed(error)) {
        await runner.disable("带单项目已关闭（11012030）");
        return;
      }
      await sleep(30_000);
    }
  }
  if (stopping) return;

  // 重开时先按 shadow 语义静默追平停机期间的订单/划转：账本连续，但不补推历史。
  if (config.skipBacklogOnStart && push) {
    const silent = makeRunner(trader, { push: false, notifiers: [] });
    // 追平完成前不进入正式轮询，避免任何积压落到会推送的那条路径上。
    while (!stopping) {
      try {
        let signals = 0;
        // 停机很久时一次分页拉不全，循环到没有新单为止；上限防止死循环。
        for (let round = 0; round < 10; round += 1) {
          const missed = await silent.cycle();
          signals += missed.length;
          if (missed.length === 0) break;
        }
        log("启动静默追平", { trader: trader.id, signals });
        break;
      } catch (error) {
        log("启动静默追平失败", { trader: trader.id, error: String(error) });
        if (isProjectClosed(error)) {
          await runner.disable("带单项目已关闭（11012030）");
          return;
        }
        await sleep(30_000);
      }
    }
    if (stopping) return;
    // 兜底：把正式轮询的起点钉在当前，宁可漏数据也绝不补推历史。
    runner.alignCursorToNow();
  }
  if (stopping) return;

  void tick(runner);
  const timer = setInterval(() => void tick(runner), interval);
  timers.set(runner.ref.id, timer);
  log("已排程", { trader: trader.id, intervalMs: interval });
}

async function tick(runner: TraderRunner): Promise<void> {
  if (stopping) return;
  try {
    const emitted = await runner.cycle();
    if (emitted.length > 0) {
      log("本轮信号", { trader: runner.ref.id, count: emitted.length });
    }
  } catch (error) {
    await runner.reportFailure(error);
    if (isProjectClosed(error)) {
      const timer = timers.get(runner.ref.id);
      if (timer) clearInterval(timer);
      timers.delete(runner.ref.id);
      await runner.disable("带单项目已关闭（11012030）");
    }
  }
}

function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log("收到退出信号", { signal });
  for (const timer of timers.values()) clearInterval(timer);
  if (keepalive) clearInterval(keepalive);
  store.close();
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

void Promise.all(runners.map((runner, index) => startTrader(runner, enabledTraders[index]!, index)))
  .then(() => {
    // 所有交易员都被停用（如项目关闭）时保持进程存活，避免 systemd 每 5 秒重启。
    if (!stopping && timers.size === 0) {
      log("没有运行中的交易员，保持进程存活");
      keepalive = setInterval(() => {}, 3_600_000);
    }
  })
  .catch((error) => {
    log("启动失败", { error: String(error) });
    process.exit(1);
  });
