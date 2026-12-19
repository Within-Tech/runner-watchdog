// 决策逻辑：纯函数，不做 I/O。输入上一轮状态与本轮观测，输出本轮状态、每个组织变量该指向哪里、要通知的事件。

// 每组 runner 管理的组织变量。变量指向自托管时保持原值，指向托管时删除（各 workflow 的 runs-on 回退到托管）。
//   slots：该组槽位总数，按「槽位数 - 忙碌数」算空闲；变量的 minFree 是用本机的最低空闲数。
//   probe：是否受 Mac mini 网络探测约束。
//   repos：排队救援时扫描的仓库（只扫用到这些变量的仓库）。
export const GROUPS = [
  {
    key: "ai-review",
    label: "ai-review",
    slots: 6,
    probe: true,
    vars: [
      // 一个 CI job 只占 1 个槽位。
      { name: "CI_RUNS_ON", minFree: 1 },
      // 一个 PR 的 Claude 与 Codex 两个审查要同时跑。
      { name: "AI_REVIEW_RUNS_ON", minFree: 2 },
    ],
    repos: [
      "plum_backend",
      "plum_chat",
      "plum_admin",
      "plum-billing",
      "plum_da",
      "plum-tracking-sdk",
      "plum_android",
      "plum_ios",
      "community-feedback",
    ],
  },
  {
    key: "ios-host",
    label: "ios-host",
    vars: [{ name: "MOBILE_RUNS_ON" }],
    repos: ["plum_ios", "plum_android"],
  },
  {
    key: "android-host",
    label: "android-host",
    vars: [{ name: "ANDROID_RUNS_ON" }],
    repos: ["plum_android"],
  },
];

// 连续几次（每分钟一次）没有在线 runner 才判离线：一次性 VM 换新时会短暂离线。
export const OFFLINE_AFTER = 2;
// 判离线后连续几次在线才切回。
export const ONLINE_AFTER = 3;

export const PROBE = {
  // 最近几次探测里有几次不合格就判网络变差。
  window: 3,
  badToDegrade: 2,
  // 变差后连续几次合格才恢复。
  goodToRecover: 5,
  // 收到过心跳、但超过这么久没有新的，按网络不可用处理（探测或代理挂了）。
  staleMs: 5 * 60 * 1000,
  // 合格速度。512 KB 的探测里建连、TLS 与跳转占了大半时间，正常时实测约 400 KB/s（大文件 3–13 MB/s），
  // 12-18 限速时约 30 KB/s；取 100 KB/s，两边各留约 3–4 倍余量。
  minBytesPerSec: 100 * 1024,
};

// 统计带某标签的在线 runner 数与其中忙碌的数量；一次性 VM 留下的离线旧注册不计。
export function countRunners(runners, label) {
  const online = runners.filter(
    (r) => r.status === "online" && r.labels.some((l) => l.name === label),
  );
  return { online: online.length, busy: online.filter((r) => r.busy).length };
}

export function sampleOk(sample) {
  return (
    sample.ok === true &&
    sample.seconds > 0 &&
    sample.bytes / sample.seconds >= PROBE.minBytesPerSec
  );
}

// 收到一次心跳后更新网络状态。
export function updateNetwork(prev, sample, now) {
  const ok = sampleOk(sample);
  const recent = [
    ...(prev?.recent ?? []),
    {
      at: now,
      ok,
      kbps: sample.seconds > 0 ? Math.round(sample.bytes / sample.seconds / 1024) : 0,
      error: sample.error || undefined,
    },
  ].slice(-PROBE.window);
  let degraded = prev?.degraded ?? false;
  let goodStreak = ok ? (prev?.goodStreak ?? 0) + 1 : 0;
  if (!degraded && recent.filter((s) => !s.ok).length >= PROBE.badToDegrade) {
    degraded = true;
    goodStreak = 0;
  } else if (degraded && goodStreak >= PROBE.goodToRecover) {
    degraded = false;
  }
  return { degraded, goodStreak, recent, lastAt: now };
}

// 网络是否可用。从未收到心跳时不限制（探测尚未部署）。
export function networkHealth(net, now) {
  if (net?.lastAt == null) return { healthy: true, reason: "尚未收到心跳" };
  if (now - net.lastAt > PROBE.staleMs) {
    const minutes = Math.round((now - net.lastAt) / 60000);
    return { healthy: false, reason: `${minutes} 分钟没有收到 Mac mini 的心跳` };
  }
  if (net.degraded) {
    const last = net.recent.at(-1);
    return {
      healthy: false,
      reason: `到 GitHub 的探测不合格（最近一次 ${last.kbps} KB/s${last.error ? `，${last.error}` : ""}）`,
    };
  }
  return { healthy: true, reason: "" };
}

// 评估一组 runner：更新离线判断，给出每个变量的目标（self / hosted）与事件。
export function evaluateGroup(group, prev, obs, net) {
  const state = {
    offline: prev.offline ?? false,
    zeroStreak: prev.zeroStreak ?? 0,
    onlineStreak: prev.onlineStreak ?? 0,
    netHealthy: prev.netHealthy,
  };
  const events = [];

  if (obs.online === 0) {
    state.zeroStreak += 1;
    state.onlineStreak = 0;
    if (!state.offline && state.zeroStreak >= OFFLINE_AFTER) {
      state.offline = true;
      events.push({ type: "offline" });
    }
  } else {
    state.zeroStreak = 0;
    if (state.offline) {
      state.onlineStreak += 1;
      if (state.onlineStreak >= ONLINE_AFTER) {
        state.offline = false;
        state.onlineStreak = 0;
        events.push({ type: "online", online: obs.online });
      }
    }
  }

  if (group.probe) {
    if (state.netHealthy !== undefined && state.netHealthy !== net.healthy) {
      events.push({ type: net.healthy ? "net-ok" : "net-bad", reason: net.reason });
    }
    state.netHealthy = net.healthy;
  }

  const free = group.slots ? Math.max(0, group.slots - obs.busy) : undefined;
  const desired = {};
  for (const v of group.vars) {
    if (state.offline) desired[v.name] = { target: "hosted", reason: "runner 全部离线" };
    else if (group.probe && !net.healthy) desired[v.name] = { target: "hosted", reason: net.reason };
    else if (v.minFree && free < v.minFree)
      desired[v.name] = { target: "hosted", reason: `空闲槽位 ${free} 个，不足 ${v.minFree} 个` };
    else desired[v.name] = { target: "self", reason: "" };
  }
  return { state, desired, events, free };
}
