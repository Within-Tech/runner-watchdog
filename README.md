# runner-watchdog

办公室 Mac mini 上的自托管 runner 掉线时，自动把用它的 workflow 切到 GitHub 托管 runner；恢复后切回。按 runner 标签分组，每组各自检查、各自记状态（[`watchdog.yml`](.github/workflows/watchdog.yml) 的 matrix）：

| 标签 | runner | 管理的组织变量 | 回退 | 状态变量 |
|---|---|---|---|---|
| `ai-review` | Mac mini 上的一次性 Linux VM（arm64） | `CI_RUNS_ON`、`AI_REVIEW_RUNS_ON` | `ubuntu-24.04` | `RUNNER_WATCHDOG_STATE` |
| `ios-host` | Mac mini 宿主机上的 iOS 槽位（macOS，runner 组 `ios_host`） | `MOBILE_RUNS_ON`（plum_ios 的 CI 与 TestFlight） | iOS CI 跳过、iOS TestFlight `xcode-27` | `RUNNER_WATCHDOG_STATE_MOBILE` |
| `android-host` | Mac mini 宿主机上的 Android 槽位（macOS，runner 组 `ios_host`） | `ANDROID_RUNS_ON`（plum_android 的 CI，变量只对 plum_android 可见） | `ubuntu-24.04` | `RUNNER_WATCHDOG_STATE_ANDROID` |

放在公共仓库是为了让每 10 分钟一次的定时任务不消耗私有仓库的 Actions 分钟。运行日志是公开的；凭证只在仓库 secret 里。

## 工作方式

各仓库 workflow 的 `runs-on` 读取上表的**组织变量**（visibility=private，所有私有仓库可见），未设置时回退托管 runner。仓库级同名变量会覆盖组织变量，所以各仓库不要再单独配置：

```yaml
runs-on: ${{ vars.CI_RUNS_ON && fromJSON(vars.CI_RUNS_ON) || 'ubuntu-24.04' }}
```

[`watchdog`](watchdog) 每次运行：

1. 统计组织里带该组标签且在线的 runner（一次性 VM 留下的离线旧注册不算）。为 0 时隔 60 秒复查一次。
2. **全部离线**：把该组的组织变量的值和可见范围（selected 时含仓库列表）写进状态变量，再删除它们；然后扫描组织内所有未归档仓库，对还在排队等自托管 runner 的 run 做 force-cancel 并重跑（已排队 job 的 runner 在排队时就已确定，删变量不会改变它们）。发飞书通知。
3. **降级后恢复在线**：连续 2 次检查（约 20 分钟）都在线，按记录原样重建组织变量，发飞书通知。只恢复看门狗自己删掉的变量。

可以用环境变量 `VARS`、`RUNNER_LABEL`、`RESTORE_AFTER` 等覆盖默认值，见脚本开头。

## 状态与手动控制

状态存在本仓库的变量（每组一个，见上表；JSON），首次运行自动创建：

```json
{"mode":"healthy|degraded|disabled","removed":[{"name":"...","value":"...","visibility":"private"}],"online_checks":0,"changed_at":"..."}
```

- **暂停看门狗**（例如有意让各仓库长期走托管 runner）：把对应组状态变量的 `mode` 改成 `disabled`。改回 `healthy` 即恢复。
- **试运行**：Actions → Runner watchdog → Run workflow，勾选 `dry_run`，只打印计划中的写操作。

## 配置

仓库 secret：

| Secret | 说明 |
|---|---|
| `RUNNER_WATCHDOG_TOKEN` | Fine-grained PAT，资源所有者 `Within-Tech`，All repositories。组织权限：Self-hosted runners 读、Variables 读写。仓库权限：Actions 读写、Variables 读写（本仓库存状态） |
| `FEISHU_WEBHOOK_TOKEN` | 飞书机器人 webhook token，可选；不配置则不发通知 |

公共仓库 60 天没有提交时，GitHub 会自动停用定时任务；workflow 每次运行都会用 `GITHUB_TOKEN` 重新启用自己。

## 测试

```bash
tests/test-watchdog   # 用 tests/fake/gh 模拟 GitHub API，不访问网络
shellcheck watchdog tests/test-watchdog tests/fake/gh
```
