# runner-watchdog

办公室 Mac mini 上的自托管 runner（标签 `ai-review`）掉线时，自动把 CI / AI Review 切到 GitHub 托管 runner；恢复后切回。

放在公共仓库是为了让每 10 分钟一次的定时任务不消耗私有仓库的 Actions 分钟。运行日志是公开的；凭证只在仓库 secret 里。

## 工作方式

各仓库 workflow 的 `runs-on` 由仓库变量决定，未设置时回退 `ubuntu-24.04`：

```yaml
runs-on: ${{ vars.CI_RUNS_ON && fromJSON(vars.CI_RUNS_ON) || 'ubuntu-24.04' }}
```

[`watchdog`](watchdog) 每次运行：

1. 统计组织里带 `ai-review` 标签且在线的 runner（一次性 VM 留下的离线旧注册不算）。为 0 时隔 60 秒复查一次。
2. **全部离线**：把受管仓库里的 `CI_RUNS_ON`、`AI_REVIEW_RUNS_ON` 的原值写进状态变量，再删除这些变量；然后对还在排队等自托管 runner 的 run 做 force-cancel 并重跑（已排队 job 的 runner 在排队时就已确定，删变量不会改变它们）。发飞书通知。
3. **降级后恢复在线**：连续 2 次检查（约 20 分钟）都在线，按记录的原值把变量加回去，发飞书通知。只恢复看门狗自己删掉的变量。

受管仓库默认是 `plum_backend plum_admin plum_chat plum-billing`，可以用环境变量 `REPOS`、`VARS`、`RUNNER_LABEL`、`RESTORE_AFTER` 等覆盖，见脚本开头。

## 状态与手动控制

状态存在本仓库的变量 `RUNNER_WATCHDOG_STATE`（JSON），首次运行自动创建：

```json
{"mode":"healthy|degraded|disabled","removed":[{"repo":"...","name":"...","value":"..."}],"online_checks":0,"changed_at":"..."}
```

- **暂停看门狗**（例如有意让各仓库长期走托管 runner）：把 `mode` 改成 `disabled`。改回 `healthy` 即恢复。
- **试运行**：Actions → Runner watchdog → Run workflow，勾选 `dry_run`，只打印计划中的写操作。

## 配置

仓库 secret：

| Secret | 说明 |
|---|---|
| `RUNNER_WATCHDOG_TOKEN` | Fine-grained PAT，资源所有者 `Within-Tech`。组织权限：Self-hosted runners 读。仓库（受管的 4 个 + 本仓库）权限：Variables 读写、Actions 读写 |
| `FEISHU_WEBHOOK_TOKEN` | 飞书机器人 webhook token，可选；不配置则不发通知 |

公共仓库 60 天没有提交时，GitHub 会自动停用定时任务；workflow 每次运行都会用 `GITHUB_TOKEN` 重新启用自己。

## 测试

```bash
tests/test-watchdog   # 用 tests/fake/gh 模拟 GitHub API，不访问网络
shellcheck watchdog tests/test-watchdog tests/fake/gh
```
