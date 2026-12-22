import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GROUPS,
  OFFLINE_AFTER_MS,
  ONLINE_AFTER_MS,
  PROBE,
  SLOT_RESTORE_AFTER_MS,
  countRunners,
  evaluateGroup,
  networkHealth,
  updateNetwork,
} from "../src/decide.js";

const ai = GROUPS.find((g) => g.key === "ai-review");
const ios = GROUPS.find((g) => g.key === "ios-host");
const healthy = { healthy: true, reason: "" };
const targets = (r) => Object.fromEntries(Object.entries(r.desired).map(([k, v]) => [k, v.target]));

test("countRunners 只统计在线且带标签的 runner", () => {
  const label = (n) => [{ name: "self-hosted" }, { name: n }];
  const runners = [
    { status: "online", busy: true, labels: label("ai-review") },
    { status: "online", busy: false, labels: label("ai-review") },
    { status: "offline", busy: false, labels: label("ai-review") },
    { status: "online", busy: true, labels: label("ios-host") },
  ];
  assert.deepEqual(countRunners(runners, "ai-review"), { online: 2, busy: 1 });
});

test("空闲槽位：CI 需要 1 个、AI Review 需要 2 个", () => {
  assert.deepEqual(targets(evaluateGroup(ai, {}, { online: 6, busy: 4 }, healthy)), {
    CI_RUNS_ON: "self",
    AI_REVIEW_RUNS_ON: "self",
  });
  assert.deepEqual(targets(evaluateGroup(ai, {}, { online: 6, busy: 5 }, healthy)), {
    CI_RUNS_ON: "self",
    AI_REVIEW_RUNS_ON: "hosted",
  });
  assert.deepEqual(targets(evaluateGroup(ai, {}, { online: 6, busy: 6 }, healthy)), {
    CI_RUNS_ON: "hosted",
    AI_REVIEW_RUNS_ON: "hosted",
  });
});

test("连续 60 秒没有在线 runner 才判离线，连续在线 2 分钟才恢复（按时长，与检查间隔无关）", () => {
  const off = { online: 0, busy: 0 };
  const on = { online: 1, busy: 0 };
  let r = evaluateGroup(ios, {}, off, healthy, 0);
  for (const t of [15_000, 30_000, 45_000]) {
    r = evaluateGroup(ios, r.state, off, healthy, t);
    assert.equal(r.state.offline, false, `${t}ms 仍未判离线`);
  }
  assert.equal(r.desired.MOBILE_RUNS_ON.target, "self");
  r = evaluateGroup(ios, r.state, off, healthy, OFFLINE_AFTER_MS);
  assert.equal(r.state.offline, true);
  assert.deepEqual(r.events, [{ type: "offline" }]);
  assert.equal(r.desired.MOBILE_RUNS_ON.target, "hosted");
  const back = 100_000;
  r = evaluateGroup(ios, r.state, on, healthy, back);
  r = evaluateGroup(ios, r.state, on, healthy, back + ONLINE_AFTER_MS - 15_000);
  assert.equal(r.state.offline, true);
  r = evaluateGroup(ios, r.state, on, healthy, back + ONLINE_AFTER_MS);
  assert.equal(r.state.offline, false);
  assert.deepEqual(r.events, [{ type: "online", online: 1 }]);
});

test("中途掉线会让恢复重新计时，短暂恢复在线也会让离线重新计时", () => {
  let s = { offline: true, onlineSince: 0 };
  s = evaluateGroup(ios, s, { online: 0, busy: 0 }, healthy, 60_000).state;
  assert.equal(s.onlineSince, undefined);
  s = evaluateGroup(ios, s, { online: 1, busy: 0 }, healthy, 75_000).state;
  assert.equal(s.onlineSince, 75_000);
  let t = evaluateGroup(ios, {}, { online: 0, busy: 0 }, healthy, 0).state;
  t = evaluateGroup(ios, t, { online: 1, busy: 0 }, healthy, 30_000).state;
  t = evaluateGroup(ios, t, { online: 0, busy: 0 }, healthy, 45_000).state;
  t = evaluateGroup(ios, t, { online: 0, busy: 0 }, healthy, 90_000).state;
  assert.equal(t.offline, false, "从 45s 起算，90s 时还不到 60 秒");
});

test("槽位不足切走后，空闲连续够用 SLOT_RESTORE_AFTER_MS 才切回", () => {
  const step = (prev, busy, t) => evaluateGroup(ai, prev, { online: 6, busy }, healthy, t);
  let r = step({}, 6, 0);
  assert.deepEqual(targets(r), { CI_RUNS_ON: "hosted", AI_REVIEW_RUNS_ON: "hosted" });
  // 空出来了，但还没稳定：保持托管。
  r = step(r.state, 3, 15_000);
  assert.deepEqual(targets(r), { CI_RUNS_ON: "hosted", AI_REVIEW_RUNS_ON: "hosted" });
  // 又被占满：重新计时。
  r = step(r.state, 6, 30_000);
  r = step(r.state, 3, 45_000);
  r = step(r.state, 3, 45_000 + SLOT_RESTORE_AFTER_MS - 1);
  assert.deepEqual(targets(r), { CI_RUNS_ON: "hosted", AI_REVIEW_RUNS_ON: "hosted" });
  r = step(r.state, 3, 45_000 + SLOT_RESTORE_AFTER_MS);
  assert.deepEqual(targets(r), { CI_RUNS_ON: "self", AI_REVIEW_RUNS_ON: "self" });
  assert.deepEqual(r.state.slotHeld, {});
  // 只有 AI Review 不够（空闲 1 个）：CI 不受影响，AI Review 按自己的计时切回。
  r = step(r.state, 5, 200_000);
  assert.deepEqual(targets(r), { CI_RUNS_ON: "self", AI_REVIEW_RUNS_ON: "hosted" });
  r = step(r.state, 4, 215_000);
  assert.deepEqual(targets(r), { CI_RUNS_ON: "self", AI_REVIEW_RUNS_ON: "hosted" });
  r = step(r.state, 4, 215_000 + SLOT_RESTORE_AFTER_MS);
  assert.deepEqual(targets(r), { CI_RUNS_ON: "self", AI_REVIEW_RUNS_ON: "self" });
});

test("从未因槽位切走时，槽位够用直接走自托管", () => {
  const r = evaluateGroup(ai, {}, { online: 6, busy: 4 }, healthy, 0);
  assert.deepEqual(targets(r), { CI_RUNS_ON: "self", AI_REVIEW_RUNS_ON: "self" });
});

test("网络变差只影响带 probe 的组，并在变化时发事件", () => {
  const bad = { healthy: false, reason: "探测不合格" };
  let r = evaluateGroup(ai, { netHealthy: true }, { online: 6, busy: 0 }, bad);
  assert.deepEqual(targets(r), { CI_RUNS_ON: "hosted", AI_REVIEW_RUNS_ON: "hosted" });
  assert.deepEqual(r.events, [{ type: "net-bad", reason: "探测不合格" }]);
  r = evaluateGroup(ai, r.state, { online: 6, busy: 0 }, bad);
  assert.deepEqual(r.events, []);
  r = evaluateGroup(ai, r.state, { online: 6, busy: 0 }, healthy);
  assert.equal(r.events[0].type, "net-ok");
  assert.equal(evaluateGroup(ios, {}, { online: 1, busy: 0 }, bad).desired.MOBILE_RUNS_ON.target, "self");
});

test("首次评估不因网络状态发事件", () => {
  const r = evaluateGroup(ai, {}, { online: 6, busy: 0 }, { healthy: false, reason: "x" });
  assert.deepEqual(r.events, []);
});

const good = { ok: true, bytes: 524288, seconds: 0.5 };
const slow = { ok: true, bytes: 524288, seconds: 17 };
const failed = { ok: false, bytes: 0, seconds: 20, error: "TLS" };

test("最近三次有两次不合格判网络变差，之后连续五次合格才恢复", () => {
  let net;
  net = updateNetwork(net, good, 1);
  net = updateNetwork(net, slow, 2);
  assert.equal(net.degraded, false);
  net = updateNetwork(net, failed, 3);
  assert.equal(net.degraded, true);
  for (let i = 0; i < PROBE.goodToRecover - 1; i += 1) net = updateNetwork(net, good, 10 + i);
  assert.equal(net.degraded, true);
  net = updateNetwork(net, good, 20);
  assert.equal(net.degraded, false);
  assert.equal(net.recent.length, PROBE.window);
});

test("恢复途中再失败一次要重新计数", () => {
  let net = { degraded: true, goodStreak: 4, recent: [], lastAt: 0 };
  net = updateNetwork(net, failed, 1);
  assert.equal(net.goodStreak, 0);
  net = updateNetwork(net, good, 2);
  assert.equal(net.degraded, true);
});

test("networkHealth：未上报不限制，心跳中断按不可用", () => {
  assert.equal(networkHealth(undefined, 0).healthy, true);
  const net = updateNetwork(undefined, good, 0);
  assert.equal(networkHealth(net, PROBE.staleMs).healthy, true);
  const stale = networkHealth(net, PROBE.staleMs + 60000);
  assert.equal(stale.healthy, false);
  assert.match(stale.reason, /心跳/);
});

test("网络变差的原因带上探测时的代理节点", () => {
  let net;
  for (const t of [1, 2]) net = updateNetwork(net, { ok: false, bytes: 0, seconds: 15, error: "超时", node: "light1" }, t);
  const h = networkHealth(net, 3);
  assert.equal(h.healthy, false);
  assert.match(h.reason, /0 KB\/s，超时，代理节点 light1）$/);
  // 旧版探测不带节点时不显示
  let old;
  for (const t of [1, 2]) old = updateNetwork(old, { ok: false, bytes: 0, seconds: 15, error: "超时" }, t);
  assert.doesNotMatch(networkHealth(old, 3).reason, /代理节点/);
});
