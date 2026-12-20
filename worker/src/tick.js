// 每 15 秒一次的检查：读 runner 与网络状态，按组决定组织变量指向自托管还是托管，离线时救援排队中的 run。
// 与运行环境无关（存储与 fetch 由调用方传入），测试直接调用。

import { GROUPS, countRunners, evaluateGroup, networkHealth } from "./decide.js";
import { BudgetExceeded, makeGitHub } from "./github.js";

// 离线期间每隔多久重新扫描一遍仓库；force-cancel 后最多等多久再重跑。
const RESCAN_MS = 10 * 60 * 1000;
const CANCEL_WAIT_MS = 3 * 60 * 1000;

export function stateKey(dry) {
  // 试运行的状态单独存放，切到正式运行时从干净状态开始，不会误以为某个变量是自己删的。
  return dry ? "dry:groups" : "groups";
}

export async function runTick({ env, storage, fetchImpl = fetch, now = Date.now(), log = console.log, groups = GROUPS }) {
  const dry = env.DRY_RUN === "true";
  const paused = new Set((env.PAUSED ?? "").split(",").map((s) => s.trim()).filter(Boolean));
  const gh = makeGitHub({ token: env.GITHUB_TOKEN, org: env.ORG, dry, fetchImpl, log });
  const key = stateKey(dry);
  const all = (await storage.get(key)) ?? {};
  const net = networkHealth(await storage.get("net"), now);
  const runners = await gh.listRunners();
  const notes = [];
  let errors = 0;

  for (const group of groups) {
    if (paused.has(group.key)) {
      log(JSON.stringify({ group: group.key, paused: true }));
      continue;
    }
    // 一组出错只影响这一组，其余组照常处理；未完成的切换下一分钟重试。
    try {
      notes.push(...(await runGroup({ group, all, key, storage, runners, net, gh, now, log, dry })));
    } catch (e) {
      errors += 1;
      log(JSON.stringify({ group: group.key, error: String(e?.message ?? e) }));
    }
  }

  for (const n of notes) await notify(env, n, { dry, fetchImpl, log });
  return { used: gh.used(), errors };
}

async function runGroup({ group, all, key, storage, runners, net, gh, now, log, dry }) {
  const prev = all[group.key] ?? {};
  const obs = countRunners(runners, group.label);
  const { state, desired, events, free } = evaluateGroup(group, prev, obs, net, now);
  // removed：删除前记下的原值，用于原样重建；deleted：删除已成功。分开记录，删除失败时下一轮会重试，
  // 不会因为「已记下原值」就误以为已经切到托管。
  state.removed = { ...(prev.removed ?? {}) };
  state.deleted = { ...(prev.deleted ?? {}) };
  state.rescue = prev.rescue;
  const save = async () => {
    all[group.key] = state;
    await storage.put(key, all);
  };

  const changes = [];
  for (const v of group.vars) {
    const { target, reason } = desired[v.name];
    if (target === "hosted") {
      if (!state.removed[v.name]) {
        const snapshot = await gh.snapshotVar(v.name);
        if (!snapshot) continue; // 本来就没设置，已经走托管
        state.removed[v.name] = snapshot;
        await save();
      }
      if (!state.deleted[v.name]) {
        await gh.deleteVar(v.name);
        state.deleted[v.name] = true;
        await save();
        changes.push(`${v.name} → 托管（${reason}）`);
      }
    } else if (state.removed[v.name]) {
      await gh.restoreVar(state.removed[v.name]);
      delete state.removed[v.name];
      delete state.deleted[v.name];
      await save();
      changes.push(`${v.name} → 自托管`);
    }
  }

  if (state.offline) {
    state.rescue = await rescue(gh, group, state.rescue, now, log);
  } else {
    state.rescue = undefined;
  }
  await save();
  log(JSON.stringify({ group: group.key, ...obs, free, net: net.healthy, offline: state.offline, changes, dry }));
  return events.map((e) => describe(group, e, changes, state.rescue));
}

// 取消并重跑仍在排队等这组自托管 runner 的 run。已排队 job 的 runner 在排队时就已确定，删变量不影响它们。
// 预算不够时保留进度，下一分钟继续。
async function rescue(gh, group, prev, now, log) {
  const r = prev ?? { idx: 0, scanAt: now, pending: [], rerun: 0 };
  try {
    for (const p of [...r.pending]) {
      const run = await gh.getRun(p.repo, p.id);
      if (run.status !== "completed" && now - p.at < CANCEL_WAIT_MS) continue;
      await gh.rerun(p.repo, p.id);
      r.pending = r.pending.filter((x) => x !== p);
      r.rerun += 1;
      log(JSON.stringify({ group: group.key, rerun: `${p.repo}#${p.id}` }));
    }
    if (r.idx >= group.repos.length && now - r.scanAt >= RESCAN_MS) {
      r.idx = 0;
      r.scanAt = now;
    }
    while (r.idx < group.repos.length) {
      const repo = group.repos[r.idx];
      for (const status of ["queued", "in_progress"]) {
        for (const run of await gh.listRuns(repo, status)) {
          if (r.pending.some((p) => p.repo === repo && p.id === run.id)) continue;
          const jobs = await gh.listJobs(repo, run.id);
          const stuck = jobs.some(
            (j) => j.status === "queued" && j.labels.includes("self-hosted") && j.labels.includes(group.label),
          );
          if (!stuck) continue;
          await gh.forceCancel(repo, run.id);
          r.pending.push({ repo, id: run.id, at: now });
          log(JSON.stringify({ group: group.key, cancelled: `${repo}#${run.id}` }));
        }
      }
      r.idx += 1;
    }
  } catch (e) {
    if (!(e instanceof BudgetExceeded)) throw e;
    log(JSON.stringify({ group: group.key, rescue: "预算用完，下一分钟继续", idx: r.idx }));
  }
  return r;
}

function describe(group, e, changes, rescueState) {
  const label = `\`${group.label}\``;
  const changed = changes.length ? `\n${changes.join("\n")}` : "";
  switch (e.type) {
    case "offline":
      return {
        title: "🔴 自托管 runner 离线，已切到 GitHub 托管 runner",
        template: "red",
        text: `带 ${label} 标签的 runner 全部离线。${changed}\n排队中的 run 会被取消后重跑${rescueState ? `（本轮已取消 ${rescueState.pending.length} 个）` : ""}。恢复在线后自动切回。`,
      };
    case "online":
      return {
        title: "🟢 自托管 runner 已恢复",
        template: "green",
        text: `在线的 ${label} runner：${e.online} 个。${changed}`,
      };
    case "net-bad":
      return {
        title: "🟡 Mac mini 到 GitHub 的网络变差，已切到 GitHub 托管 runner",
        template: "yellow",
        text: `${e.reason}。${changed}\n探测恢复正常后自动切回。`,
      };
    case "net-ok":
      return {
        title: "🟢 Mac mini 网络已恢复",
        template: "green",
        text: `到 GitHub 的探测恢复正常，空闲槽位够用时切回自托管。${changed}`,
      };
    default:
      return { title: e.type, template: "blue", text: changed };
  }
}

// 发飞书卡片；失败只记日志。
async function notify(env, { title, template, text }, { dry, fetchImpl, log }) {
  log(JSON.stringify({ notify: title, text }));
  if (!env.FEISHU_WEBHOOK_TOKEN || dry) return;
  try {
    const res = await fetchImpl(`https://open.feishu.cn/open-apis/bot/v2/hook/${env.FEISHU_WEBHOOK_TOKEN}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        msg_type: "interactive",
        card: {
          header: { title: { tag: "plain_text", content: title }, template },
          elements: [{ tag: "div", text: { tag: "lark_md", content: text } }],
        },
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (body.code !== 0) log(JSON.stringify({ notify_failed: body }));
  } catch (e) {
    log(JSON.stringify({ notify_failed: String(e) }));
  }
}
