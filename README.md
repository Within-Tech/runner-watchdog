# runner-watchdog

决定 Within-Tech 各仓库的 job 用办公室 Mac mini 上的自托管 runner 还是 GitHub 托管 runner。运行在 Cloudflare Worker 上，
每 15 秒检查一次（cron 每分钟触发，每次在第 0、15、30、45 秒各检查一次，见 `worker/src/index.js` 的 `TICKS_PER_MINUTE`），
**只改组织变量**，是这些变量唯一的写入方。

| 组 | runner | 组织变量 | 用自托管的条件 |
|---|---|---|---|
| `ai-review` | Mac mini 上 6 个一次性 Linux VM 槽位 | `CI_RUNS_ON` | 在线、网络探测正常、空闲槽位 ≥ 1 |
| | | `AI_REVIEW_RUNS_ON` | 同上，空闲槽位 ≥ 2（Claude 与 Codex 同时跑） |
| `ios-host` | Mac mini 宿主机 iOS 槽位 | `MOBILE_RUNS_ON` | 在线 |
| `android-host` | Mac mini 宿主机 Android 槽位 | `ANDROID_RUNS_ON` | 在线 |

各仓库 workflow 的 `runs-on` 读组织变量，变量不存在时用托管 runner：

```yaml
runs-on: ${{ vars.CI_RUNS_ON && fromJSON(vars.CI_RUNS_ON) || 'ubuntu-24.04' }}
```

仓库级同名变量会覆盖组织变量，各仓库**不要**再单独设置。

## 工作方式

- **切到托管**：记下变量的值与可见范围（selected 时含仓库列表）后删除；**切回**：按记录原样重建。只恢复自己删掉的变量。
- **空闲槽位** = 槽位数 − 忙碌的 runner 数。不足时立即切到托管；重新够用后要连续保持 1 分钟才切回，避免高峰期来回切。不发通知。
- **离线**：连续 60 秒没有在线 runner 判离线，连续在线 2 分钟后切回（按时长计，与检查间隔无关）。
- **排队救援**：离线或网络变差期间（统称故障）扫描该组用到的仓库，把仍在排队等自托管 runner 的 run force-cancel 后重跑
  （已排队 job 的 runner 在排队时就已确定，删变量不影响它们）。请求预算不够时保留进度，下一轮继续。
- **失败重跑**：每 2 分钟扫一遍这些仓库最近 3 小时的 run，因 Mac mini 故障失败的各自动重跑一次（只重跑失败的 job，发飞书通知）。
  条件：push / pull_request 触发（定时、手动触发的不碰）、第 1 次尝试、结论 failure / timed_out、PR 分支上没有更新的 run，
  且有失败的 job 跑在自托管 runner 上，并且它的运行时段与该组故障时段（前后各放宽 5 分钟）重叠，或 GitHub 记录 runner 失联
  （`lost communication with the server` / `received a shutdown signal`）。普通的测试失败不会重跑。
- **网络**：Mac mini 上的 [`probe.sh`](mac-mini/probe.sh) 每分钟经本机代理做两项探测，对应 CI 里最依赖网络的两类下载，把结果 POST 到 Worker：
  - 从 GitHub release 下载 512 KB（actions/setup-node 下载 Node 的同一组域名）。速度只算收到首字节之后的传输阶段；首字节超过 10 秒算失败。
  - 从 github.com 浅拉取 actions/checkout 的固定 tag `v4.2.2`（约 450 KB，actions/checkout 拉代码的同一条路）。失败或超过 10 秒算失败，12 秒强制结束。
  - 与 runner 连接的 Actions 服务完成 HTTPS 握手：`broker.actions.githubusercontent.com`（等任务）和 `pipelines…actions.githubusercontent.com`
    （建会话，主机名从 runner 诊断日志读取）。12-23 曾出现 runner 连 pipelines 全部 SSL 失败、下载与 git 却正常的情况。
  任一项不合格即本次不合格。
  不合格时**先在本机换代理节点**：把 Clash「自动切换」临时固定到延迟最低、近 1 小时没判过慢的另一个节点并立即复测，
  合格就上报合格，Worker 不切 runner；一次运行最多换 2 个节点，仍不合格才上报不合格。固定 60 分钟后解除，恢复按延迟自动选。
  日志里 `node="…"` 是探测时的节点，`switch="A → B；"` 是本次换节点记录；网络变差的飞书通知会带上节点名。
  上报 Worker 失败时重试，最多 3 次。每次的探测与上报结果在 Mac mini 的 `~/Library/Logs/plum-runner/probe.log`（超过 1 MB 轮转到 `probe.log.1`）。
  Worker 侧：最近 3 次有 2 次失败或低于 100 KB/s 判网络变差，之后连续 5 次正常才恢复；超过 5 分钟收不到心跳也按网络不可用处理。
  只约束 `ai-review` 组。
- 离线、恢复、网络变差与恢复、自动重跑时发飞书通知（配置了 `FEISHU_WEBHOOK_TOKEN` 时）。
- plum_chat 的 `ci.yml` 与 AI Review 在 workflow 内还有托管回退，失败当场换托管 runner 再跑，run 结论为成功，不会再被重跑。

决策逻辑在 [`worker/src/decide.js`](worker/src/decide.js)（纯函数），每分钟的流程在 [`worker/src/tick.js`](worker/src/tick.js)，
状态存在单个 Durable Object 里。

## 查看与控制

```bash
curl -H "Authorization: Bearer $HEARTBEAT_TOKEN" https://runner-watchdog.within-tech-homepage-deployment.workers.dev/status
npx wrangler tail runner-watchdog     # 每次检查每组一行 JSON 日志
```

- **探活**：`GET /health` 不需鉴权，3 分钟内有一次完全成功的检查返回 200，否则 503，由 Uptime Kuma（status.within.technology）监控。
- **暂停某组**：`worker/wrangler.jsonc` 的 `PAUSED` 写组名（逗号分隔）后重新部署。
- **试运行**：`DRY_RUN` 设为 `"true"` 部署，只记录计划中的写操作；试运行的状态与正式状态分开存放。

## 部署

```bash
cd worker
npm ci
npm test
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... npx wrangler deploy
```

| Secret | 说明 |
|---|---|
| `GITHUB_TOKEN` | Fine-grained PAT，资源所有者 `Within-Tech`，All repositories。组织权限：Self-hosted runners 读、Variables 读写；仓库权限：Actions 读写（排队救援） |
| `HEARTBEAT_TOKEN` | 随机串，Mac mini 上报心跳与查看状态用；Mac mini 上存于 `~/.config/plum-runner/watchdog-token` |
| `FEISHU_WEBHOOK_TOKEN` | 飞书机器人 webhook token，可选 |

Mac mini 上安装探测：

```bash
cp mac-mini/probe.sh ~/.config/plum-runner/probe.sh
echo https://runner-watchdog.within-tech-homepage-deployment.workers.dev > ~/.config/plum-runner/watchdog-url
cp mac-mini/tech.within.runner-watchdog.probe.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/tech.within.runner-watchdog.probe.plist
```

## 历史

2026-12 之前由两部分组成：本仓库 GitHub Actions 定时任务（每 10 分钟，只看是否在线，改组织变量）与 Mac mini 上的
`router.sh`（每 15 秒按空闲槽位改 5 个仓库的仓库级变量）。仓库变量覆盖组织变量，导致 Mac mini 整机离线时看门狗对这些仓库不起作用，
因此合并为这一个 Worker。
