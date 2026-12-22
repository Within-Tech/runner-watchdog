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

// 连续这么久没有在线 runner 才判离线：一次性 VM 换新时会短暂离线。按时长而不是次数判断，与检查间隔无关。
export const OFFLINE_AFTER_MS = 60 * 1000;
// 判离线后连续在线这么久才切回。
export const ONLINE_AFTER_MS = 2 * 60 * 1000;
// 槽位不足切到托管后，空闲槽位连续够用这么久才切回。高峰期槽位一空出来就被新 job 占满，
// 不等的话变量会在十几秒内来回切（12-21 上午 13 分钟切了 11 次）。
export const SLOT_RESTORE_AFTER_MS = 60 * 1000;
// 故障时段（离线或网络变差）保留多久，供判断失败的 run 是否发生在故障期间。
export const INCIDENT_KEEP_MS = 3 * 60 * 60 * 1000;

export const PROBE = {
  // 最近几次探测里有几次不合格就判网络变差。
  window: 3,
  badToDegrade: 2,
  // 变差后连续几次合格才恢复。
  goodToRecover: 5,
  // 收到过心跳、但超过这么久没有新的，按网络不可用处理（探测或代理挂了）。
  staleMs: 5 * 60 * 1000,
  // 合格速度，按探测上报的传输阶段耗时计（不含跳转、建连、TLS 与首字节等待，见 mac-mini/probe.sh）。
  // 12-20 实测正常 650–970 KB/s（大文件约 1.9 MB/s），12-18 限速时约 30 KB/s；取 100 KB/s。
  // 12-20 之前算的是总耗时，首字节等待波动到 4 秒时正常网络只有约 120 KB/s，误报过一次。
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
      node: sample.node || undefined,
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
      reason: `到 GitHub 的探测不合格（最近一次 ${last.kbps} KB/s${last.error ? `，${last.error}` : ""}${last.node ? `，代理节点 ${last.node}` : ""}）`,
    };
  }
  return { healthy: true, reason: "" };
}

// 评估一组 runner：更新离线判断，给出每个变量的目标（self / hosted）与事件。
//   zeroSince：本轮连续无在线 runner 的起点；onlineSince：离线后本轮连续在线的起点；
//   slotHeld：因槽位不足指向托管的变量 → 空闲槽位重新够用的起点（仍不足时为 null）。
//   incidents：最近的故障时段 [{ from, to }]，to 为 null 表示仍在故障中。
// 返回的 impaired 表示本轮处于故障中（离线，或受探测约束且网络变差）。
export function evaluateGroup(group, prev, obs, net, now) {
  const state = {
    offline: prev.offline ?? false,
    zeroSince: undefined,
    onlineSince: undefined,
    netHealthy: prev.netHealthy,
    slotHeld: {},
  };
  const events = [];

  if (obs.online === 0) {
    state.zeroSince = prev.zeroSince ?? now;
    if (!state.offline && now - state.zeroSince >= OFFLINE_AFTER_MS) {
      state.offline = true;
      events.push({ type: "offline" });
    }
  } else if (state.offline) {
    state.onlineSince = prev.onlineSince ?? now;
    if (now - state.onlineSince >= ONLINE_AFTER_MS) {
      state.offline = false;
      state.onlineSince = undefined;
      events.push({ type: "online", online: obs.online });
    }
  }

  if (group.probe) {
    if (state.netHealthy !== undefined && state.netHealthy !== net.healthy) {
      events.push({ type: net.healthy ? "net-ok" : "net-bad", reason: net.reason });
    }
    state.netHealthy = net.healthy;
  }

  const impaired = state.offline || (group.probe === true && !net.healthy);
  const incidents = (prev.incidents ?? [])
    .filter((i) => i.to == null || now - i.to < INCIDENT_KEEP_MS)
    .map((i) => ({ ...i }));
  const open = incidents.length > 0 && incidents.at(-1).to == null;
  if (impaired && !open) incidents.push({ from: now, to: null });
  if (!impaired && open) incidents.at(-1).to = now;
  state.incidents = incidents;

  const free = group.slots ? Math.max(0, group.slots - obs.busy) : undefined;
  const desired = {};
  for (const v of group.vars) {
    if (state.offline) desired[v.name] = { target: "hosted", reason: "runner 全部离线" };
    else if (group.probe && !net.healthy) desired[v.name] = { target: "hosted", reason: net.reason };
    else if (v.minFree && free < v.minFree) {
      desired[v.name] = { target: "hosted", reason: `空闲槽位 ${free} 个，不足 ${v.minFree} 个` };
      state.slotHeld[v.name] = null;
    } else if (v.minFree && prev.slotHeld?.[v.name] !== undefined) {
      const since = prev.slotHeld[v.name] ?? now;
      if (now - since < SLOT_RESTORE_AFTER_MS) {
        desired[v.name] = { target: "hosted", reason: `空闲槽位 ${free} 个，稳定后切回` };
        state.slotHeld[v.name] = since;
      } else desired[v.name] = { target: "self", reason: "" };
    } else desired[v.name] = { target: "self", reason: "" };
  }
  return { state, desired, events, free, impaired };
}

// 一个 job 的运行时段 [start, end] 是否与某个故障时段（前后各放宽 margin）重叠。
export function duringIncident(incidents, start, end, now, margin) {
  return (incidents ?? []).some((i) => start <= (i.to ?? now) + margin && end >= i.from - margin);
}
