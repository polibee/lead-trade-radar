# lead-trade-radar

监控币安合约带单员的**已成交委托**，每笔整理成一条信号，推送到 Telegram 和/或飞书，供人手动跟单。
不下单、不持有交易 API Key、不计算建议仓位。

规则与口径见 [`docs/spec.md`](docs/spec.md)。

## 能力

- 带单员隐藏持仓（`positionShow=false`）也能跟：站内订单流是公开的。
- 用订单流重建推定持仓，用已平仓位记录校准锚点。
- 平仓消息带杠杆、ROI、持有时间。
- 可配置在信号推送成功后，补推该带单员 X 上的新推文（按推文 ID 去重，不重复刷屏）。
- 多人配置；首次启动静默建基线，不刷屏。
- 接口字段变化、连续拉取失败（带底层网络原因）、恢复、带单员停单都会告警。
- 带单员从满员变为有空位时提醒一次（带剩余名额与检测时间），方便第一时间抢位置。

## 快速开始

```bash
cd ~/projects/lead-trade-radar
npm install
cp .env.example .env && chmod 600 .env   # 填 Telegram 或飞书凭据，至少一个

# 本地预览：bootstrap + 跑一轮，只打印不发；默认写 var/preview.sqlite，不碰生产库
npm run once

# 回放最近的真实订单，看消息长什么样
npm run replay

# 影子期统计：延迟 p50/p90、信号量、推定持仓
npm run stats

# 预览配置的 X 账号最近推文（只打印，不发、不写库）
npm run tweets
```

## 配置

`config/traders.yaml`：

```yaml
pollSeconds: 60
bootstrapDays: 14
push: false          # true 才会推送到已配置的渠道
skipBacklogOnStart: false  # true = 启动时静默追平停机期间的数据，不补推历史

traders:
  - id: aoying
    portfolioId: "5075281354358777856"   # 带单页 URL 末尾的数字
    label: 熬鹰资本
    enabled: true
    xHandle: thankUcrypto               # 可选：信号推送后补推他的 X 新推文
    xMaxTweetsPerPush: 10               # 可选：单次最多合并几条，默认 10
```

`portfolioId` 取 `https://www.binance.com/zh-CN/copy-trading/lead-details/<这串数字>`。

## 常驻

```bash
mkdir -p ~/.config/systemd/user
cp deploy/lead-trade-radar.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now lead-trade-radar
journalctl --user -u lead-trade-radar -f
```

`deploy/lead-trade-radar.service` 用 `%h` 表示当前用户 home，默认假定项目在
`~/projects/lead-trade-radar`；Node 路径按自己的安装位置改。

## 环境变量

| 变量 | 说明 |
|---|---|
| `TELEGRAM_BOT_TOKEN` | BotFather 给的 token |
| `TELEGRAM_CHAT_ID` | 私聊或群组 id |
| `FEISHU_WEBHOOK_URL` | 飞书自定义机器人 webhook；配了就启用飞书渠道 |
| `FEISHU_SECRET` | 机器人开启「签名校验」时的密钥；没开就留空 |
| `RADAR_PUSH` | `1`/`0`，临时覆盖配置里的 push |
| `CONFIG_PATH` | 默认 `config/traders.yaml` |
| `DB_PATH` | 默认 `var/radar.sqlite` |
| `HTTPS_PROXY` | 默认 `http://127.0.0.1:7890`（启动脚本已设） |

## 推送渠道

`push=true` 时至少要配置一个渠道，否则启动直接失败（避免以为在推送、实际一条没发）。
Telegram 和飞书可以同时启用：各自有独立的待发队列和送达记录，一个渠道失败不会让另一个渠道重复收到消息，
新接入的渠道也不会补发接入之前的历史信号。

配好凭据后先自检，不需要启动币安轮询：

```bash
npm run notify:test                  # 给所有已配置渠道发一条测试消息
npm run notify:test "自定义测试文案"
```

`npm run notify:test` 不会自动走代理。如果本机访问 Telegram 需要代理，先
`export NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:7890`（飞书一般不需要代理）。

### 飞书

1. 群设置 → 群机器人 → 添加机器人 → **自定义机器人**。
2. 安全设置选 **签名校验**（不建议用关键词校验：它要求每条消息都含关键词，会破坏信号文案），
   把密钥填到 `FEISHU_SECRET`，webhook 地址填到 `FEISHU_WEBHOOK_URL`。
3. 只能用 IP 白名单时，把运行机器的出口 IP 加进白名单，`FEISHU_SECRET` 留空即可。

消息用 `msg_type: text`，正文与 Telegram 完全一致：纯文本渲染，带单员昵称里有特殊字符也不会发送失败。

⚠️ webhook URL 里的 token 等同机器人密码：不要提交到仓库、不要贴到聊天里。
日志和报错只打渠道名与业务错误码，不会输出 URL。

## 数据与免责声明

- `test/fixtures/` 是 2026-11-14 从币安带单页抓的**公开数据**，包含带单员公开昵称、
  portfolioId 与已成交委托字段，仅用于离线回放测试，不代表任何投资建议。
- `test/fixtures/x-statuses.json` 是同日从 fxtwitter 公开接口抓的推文，仅用于解析测试。
- 本项目与币安、X 无关联；币安站内接口与 fxtwitter 镜像都是第三方服务，没有 SLA，可能随时失效。
- 只做信号呈报，不下单、不持有交易 API Key、不计算建议仓位。交易风险自负。

## 开发

```bash
npm run typecheck
npm test          # 离线，用 test/fixtures 里的真实响应回放
```

`test/fixtures/` 是 2026-11-14 从币安抓的真实响应：

- `orders-14d.json`：14 天 60 笔订单
- `positions.json`：108 条已平仓位
- `detail.json`：带单员详情

## 排错

| 现象 | 处理 |
|---|---|
| `SchemaChangedError` | 币安字段变了，先看 `docs/spec.md §2` 和原始响应，改适配器与 fixture |
| `全部端点不可用` | 检查代理；确认 `friendly` 路径是否也失效（`public` 已失效） |
| 消息延迟很大 | 看消息里的「延迟 Ns」，这是币安发布延迟 + 轮询间隔 |
| 推文不推送 | 确认该交易员配了 `xHandle`、`push: true`；跑 `npm run tweets` 检查代理与接口，日志搜「推文拉取失败」 |
| 重启后不补发 | 设计如此；需要补发就删 `var/radar.sqlite` 里的 `lead_order` 行 |
