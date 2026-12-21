import assert from "node:assert/strict";
import { test } from "node:test";
import { GROUPS } from "../src/decide.js";
import { runTick } from "../src/tick.js";

const SELF = '["self-hosted","ai-review"]';

// 内存里的假 GitHub：组织变量、runner、各仓库的 run 与 job。calls 记录所有写操作。
function fakeGitHub() {
  const gh = {
    vars: {
      CI_RUNS_ON: { name: "CI_RUNS_ON", value: SELF, visibility: "private" },
      AI_REVIEW_RUNS_ON: { name: "AI_REVIEW_RUNS_ON", value: SELF, visibility: "private" },
      ANDROID_RUNS_ON: { name: "ANDROID_RUNS_ON", value: '["self-hosted","android-host"]', visibility: "selected" },
    },
    selected: { ANDROID_RUNS_ON: [42] },
    runners: [],
    runs: {}, // repo -> [{id, status, jobs:[{status, labels}]}]
    calls: [],
    feishu: [],
    feishuText: [],
    annotations: {}, // job id -> [{ message }]
    fail: {}, // "METHOD path" -> 剩余失败次数，模拟 GitHub 偶发 5xx
  };
  gh.setRunners = (label, online, busy = 0) => {
    gh.runners = gh.runners.filter((r) => !r.labels.some((l) => l.name === label));
    for (let i = 0; i < online; i += 1) {
      gh.runners.push({ status: "online", busy: i < busy, labels: [{ name: "self-hosted" }, { name: label }] });
    }
  };
  const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  gh.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET";
    if (url.startsWith("https://open.feishu.cn/")) {
      const card = JSON.parse(init.body).card;
      gh.feishu.push(card.header.title.content);
      gh.feishuText.push(card.elements[0].text.content);
      return json(200, { code: 0 });
    }
    const path = url.replace("https://api.github.com/", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    const short = `${method} ${path.replace(/^(orgs|repos)\/Within-Tech\//, "")}`;
    if (gh.fail[short] > 0) {
      gh.fail[short] -= 1;
      return json(502, { message: "bad gateway" });
    }
    if (method !== "GET") gh.calls.push(short);
    let m;
    if (path.startsWith("orgs/Within-Tech/actions/runners")) return json(200, { runners: gh.runners });
    if (method === "GET" && path.startsWith("orgs/Within-Tech/actions/variables?"))
      return json(200, { variables: Object.values(gh.vars) });
    if ((m = path.match(/^orgs\/Within-Tech\/actions\/variables\/(\w+)\/repositories/)))
      return json(200, { repositories: gh.selected[m[1]].map((id) => ({ id })) });
    if (method === "DELETE" && (m = path.match(/^orgs\/Within-Tech\/actions\/variables\/(\w+)$/))) {
      delete gh.vars[m[1]];
      return json(204);
    }
    if (method === "POST" && path === "orgs/Within-Tech/actions/variables") {
      if (gh.vars[body.name]) return json(409, { message: "exists" });
      gh.vars[body.name] = { name: body.name, value: body.value, visibility: body.visibility };
      if (body.selected_repository_ids) gh.selected[body.name] = body.selected_repository_ids;
      return json(201, {});
    }
    if ((m = path.match(/^repos\/Within-Tech\/([\w-]+)\/actions\/runs\?per_page=100&created=/)))
      return json(200, { workflow_runs: gh.runs[m[1]] ?? [] });
    if ((m = path.match(/^repos\/Within-Tech\/([\w-]+)\/check-runs\/(\d+)\/annotations/)))
      return json(200, gh.annotations[m[2]] ?? []);
    if ((m = path.match(/^repos\/Within-Tech\/([\w-]+)\/actions\/runs\?status=(\w+)/)))
      return json(200, { workflow_runs: (gh.runs[m[1]] ?? []).filter((r) => r.status === m[2]) });
    if ((m = path.match(/^repos\/Within-Tech\/([\w-]+)\/actions\/runs\/(\d+)\/jobs/)))
      return json(200, { jobs: gh.runs[m[1]].find((r) => r.id === Number(m[2])).jobs });
    if ((m = path.match(/^repos\/Within-Tech\/([\w-]+)\/actions\/runs\/(\d+)\/force-cancel$/))) {
      gh.runs[m[1]].find((r) => r.id === Number(m[2])).status = "completed";
      return json(202, {});
    }
    if ((m = path.match(/^repos\/Within-Tech\/([\w-]+)\/actions\/runs\/(\d+)\/rerun-failed-jobs$/))) return json(201, {});
    if ((m = path.match(/^repos\/Within-Tech\/([\w-]+)\/actions\/runs\/(\d+)$/)))
      return json(200, gh.runs[m[1]].find((r) => r.id === Number(m[2])));
    return json(404, { message: `unexpected ${method} ${path}` });
  };
  return gh;
}

function memoryStorage() {
  const m = new Map();
  return { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)), m };
}

const env = (extra = {}) => ({ ORG: "Within-Tech", GITHUB_TOKEN: "t", FEISHU_WEBHOOK_TOKEN: "f", ...extra });
const ai = GROUPS.filter((g) => g.key === "ai-review");
const android = GROUPS.filter((g) => g.key === "android-host");

function setup(groups = ai) {
  const gh = fakeGitHub();
  const storage = memoryStorage();
  const logs = [];
  let now = 1_000_000;
  const tick = (e = env()) => {
    now += 60_000;
    return runTick({ env: e, storage, fetchImpl: gh.fetch, now, log: (l) => logs.push(l), groups });
  };
  return { gh, storage, logs, tick, at: () => now };
}

test("槽位够用时什么都不改", async () => {
  const { gh, tick } = setup();
  gh.setRunners("ai-review", 6, 3);
  await tick();
  assert.deepEqual(gh.calls, []);
});

test("槽位不足时删 AI_REVIEW_RUNS_ON，空出来后按原值重建", async () => {
  const { gh, tick } = setup();
  gh.setRunners("ai-review", 6, 5);
  await tick();
  assert.deepEqual(gh.calls, ["DELETE actions/variables/AI_REVIEW_RUNS_ON"]);
  assert.equal(gh.vars.CI_RUNS_ON.value, SELF);
  await tick(); // 仍不足：不重复删
  assert.equal(gh.calls.length, 1);
  gh.setRunners("ai-review", 6, 1);
  await tick(); // 刚空出来：先等稳定
  assert.equal(gh.vars.AI_REVIEW_RUNS_ON, undefined);
  await tick();
  assert.deepEqual(gh.vars.AI_REVIEW_RUNS_ON, { name: "AI_REVIEW_RUNS_ON", value: SELF, visibility: "private" });
  assert.deepEqual(gh.feishu, []); // 槽位切换不通知
});

test("selected 可见范围按原仓库列表重建", async () => {
  const { gh, tick } = setup(android);
  gh.setRunners("android-host", 0);
  await tick();
  await tick();
  assert.equal(gh.vars.ANDROID_RUNS_ON, undefined);
  gh.selected.ANDROID_RUNS_ON = [];
  gh.setRunners("android-host", 1);
  for (let i = 0; i < 3; i += 1) await tick();
  assert.equal(gh.vars.ANDROID_RUNS_ON.visibility, "selected");
  assert.deepEqual(gh.selected.ANDROID_RUNS_ON, [42]);
  assert.deepEqual(gh.feishu, ["🔴 自托管 runner 离线，已切到 GitHub 托管 runner", "🟢 自托管 runner 已恢复"]);
});

test("离线：删变量、取消排队等自托管的 run，完成后重跑；只动卡住的 run", async () => {
  const { gh, tick } = setup();
  gh.runs.plum_chat = [
    { id: 1, status: "queued", jobs: [{ status: "queued", labels: ["self-hosted", "ai-review"] }] },
    { id: 2, status: "in_progress", jobs: [{ status: "in_progress", labels: ["ubuntu-24.04"] }] },
  ];
  gh.setRunners("ai-review", 0);
  await tick();
  assert.deepEqual(gh.calls, []); // 第一次 0 在线先不动
  await tick();
  assert.deepEqual(gh.calls, [
    "DELETE actions/variables/CI_RUNS_ON",
    "DELETE actions/variables/AI_REVIEW_RUNS_ON",
    "POST plum_chat/actions/runs/1/force-cancel",
  ]);
  await tick();
  assert.equal(gh.calls.at(-1), "POST plum_chat/actions/runs/1/rerun-failed-jobs");
  await tick(); // 不重复处理
  assert.equal(gh.calls.filter((c) => c.includes("runs/1/")).length, 2);
  assert.equal(gh.feishu.length, 1);
});

test("网络变差时切托管，恢复后切回并各通知一次", async () => {
  const { gh, storage, tick, at } = setup();
  gh.setRunners("ai-review", 6, 0);
  const beat = (ok) =>
    storage.put("net", { degraded: !ok, goodStreak: ok ? 5 : 0, recent: [{ ok, kbps: ok ? 3000 : 30 }], lastAt: at() + 60_000 });
  await beat(true);
  await tick();
  await beat(false);
  await tick();
  assert.equal(gh.vars.CI_RUNS_ON, undefined);
  assert.equal(gh.vars.AI_REVIEW_RUNS_ON, undefined);
  await beat(true);
  await tick();
  assert.equal(gh.vars.CI_RUNS_ON.value, SELF);
  assert.deepEqual(gh.feishu, [
    "🟡 Mac mini 到 GitHub 的网络变差，已切到 GitHub 托管 runner",
    "🟢 Mac mini 网络已恢复",
  ]);
});

test("试运行不写 GitHub，状态单独存放", async () => {
  const { gh, storage, tick, logs } = setup();
  gh.setRunners("ai-review", 6, 6);
  await tick(env({ DRY_RUN: "true" }));
  assert.deepEqual(gh.calls, []);
  assert.ok(logs.some((l) => l.includes('"dry_run":true')));
  assert.ok(storage.m.has("dry:groups"));
  assert.ok(!storage.m.has("groups"));
});

test("暂停的组不处理", async () => {
  const { gh, tick } = setup();
  gh.setRunners("ai-review", 6, 6);
  await tick(env({ PAUSED: "ios-host, ai-review" }));
  assert.deepEqual(gh.calls, []);
});

test("排队救援超出预算时保留进度，下一轮继续", async () => {
  const { gh, storage, tick } = setup();
  // 每个仓库 3 个卡住的 run：一轮预算扫不完全部 9 个仓库。
  for (const repo of ai[0].repos) {
    gh.runs[repo] = [1, 2, 3].map((n) => ({
      id: n,
      status: "queued",
      jobs: [{ status: "queued", labels: ["self-hosted", "ai-review"] }],
    }));
  }
  gh.setRunners("ai-review", 0);
  await tick();
  await tick();
  const first = (await storage.get("groups"))["ai-review"].rescue;
  assert.ok(first.idx < ai[0].repos.length, `第一轮应未扫完，idx=${first.idx}`);
  for (let i = 0; i < 6; i += 1) await tick();
  const cancelled = gh.calls.filter((c) => c.endsWith("force-cancel")).length;
  assert.equal(cancelled, ai[0].repos.length * 3);
});

test("删除失败时下一轮重试，不会误以为已切到托管", async () => {
  const { gh, tick } = setup();
  gh.setRunners("ai-review", 6, 5);
  gh.fail["DELETE actions/variables/AI_REVIEW_RUNS_ON"] = 1;
  await tick();
  assert.ok(gh.vars.AI_REVIEW_RUNS_ON, "第一次删除失败，变量仍在");
  await tick();
  assert.equal(gh.vars.AI_REVIEW_RUNS_ON, undefined);
  gh.setRunners("ai-review", 6, 0);
  await tick();
  await tick();
  assert.equal(gh.vars.AI_REVIEW_RUNS_ON.value, SELF);
});

test("一组出错不影响其他组", async () => {
  const { gh, tick, logs } = setup([...GROUPS.filter((g) => g.key === "ios-host"), ...ai]);
  gh.vars.MOBILE_RUNS_ON = { name: "MOBILE_RUNS_ON", value: '["self-hosted","ios-host"]', visibility: "private" };
  gh.setRunners("ios-host", 0);
  gh.setRunners("ai-review", 6, 6);
  gh.fail["DELETE actions/variables/MOBILE_RUNS_ON"] = 5;
  assert.equal((await tick()).errors, 0);
  const result = await tick(); // ios-host 判离线，删除失败
  assert.equal(result.errors, 1, "计入错误，/health 据此判不健康");
  assert.ok(logs.some((l) => l.includes('"group":"ios-host","error"')));
  assert.equal(gh.vars.CI_RUNS_ON, undefined, "ai-review 照常切换");
});

// 已完成的失败 run：jobs 的时间用 setup() 的时钟（毫秒）表示。
const iso = (ms) => new Date(ms).toISOString();
function failedRun(id, { start, end, labels = ["self-hosted", "ai-review"], event = "pull_request", attempt = 1, conclusion = "failure", jobConclusion = "failure", branch = `b${id}`, created = start } = {}) {
  return {
    id,
    name: "ci",
    html_url: `https://github.com/Within-Tech/plum_backend/actions/runs/${id}`,
    status: "completed",
    conclusion,
    event,
    run_attempt: attempt,
    workflow_id: 7,
    head_branch: branch,
    created_at: iso(created),
    jobs: [{ id: id * 10, status: "completed", conclusion: jobConclusion, labels, started_at: iso(start), completed_at: iso(end) }],
  };
}
const reruns = (gh) => gh.calls.filter((c) => c.endsWith("rerun-failed-jobs"));

test("故障期间失败的 run 自动重跑一次，并发飞书", async () => {
  const { gh, tick, at } = setup();
  gh.setRunners("ai-review", 6, 0);
  await tick();
  gh.setRunners("ai-review", 0);
  await tick();
  await tick(); // 判离线，故障开始
  gh.runs.plum_backend = [failedRun(5, { start: at() - 120_000, end: at() - 30_000 })];
  for (let i = 0; i < 3; i += 1) await tick();
  assert.deepEqual(reruns(gh), ["POST plum_backend/actions/runs/5/rerun-failed-jobs"]);
  assert.ok(gh.feishu.includes("🔁 已自动重跑 1 个因 Mac mini 故障失败的 run"));
  assert.match(gh.feishuText.at(-1), /plum_backend · ci.*失败时处于故障期间/);
  for (let i = 0; i < 4; i += 1) await tick(); // 不重复重跑
  assert.equal(reruns(gh).length, 1);
});

test("job 先失败、故障随后才判定，也会重跑", async () => {
  const { gh, tick, at } = setup();
  gh.setRunners("ai-review", 6, 0);
  // runner 被杀，job 立刻失败；Worker 这一轮扫到了它，但还没判离线。
  gh.runs.plum_backend = [failedRun(6, { start: at(), end: at() + 60_000 })];
  await tick();
  assert.equal(reruns(gh).length, 0, "还没判离线时不重跑");
  gh.setRunners("ai-review", 0);
  for (let i = 0; i < 4; i += 1) await tick();
  assert.deepEqual(reruns(gh), ["POST plum_backend/actions/runs/6/rerun-failed-jobs"]);
});

test("没有故障时普通的失败不重跑；runner 失联的失败照样重跑", async () => {
  const { gh, tick, at } = setup();
  gh.setRunners("ai-review", 6, 0);
  gh.runs.plum_backend = [
    failedRun(7, { start: at() - 300_000, end: at() - 100_000 }),
    failedRun(8, { start: at() - 300_000, end: at() - 100_000 }),
    failedRun(9, { start: at() - 3_000_000, end: at() - 2_000_000 }), // 33 分钟前失败：过时，不重跑
  ];
  gh.annotations[80] = [{ message: "The self-hosted runner: macmini-ai-review-3 lost communication with the server." }];
  gh.annotations[90] = [{ message: "The runner has received a shutdown signal." }];
  for (let i = 0; i < 4; i += 1) await tick();
  assert.deepEqual(reruns(gh), ["POST plum_backend/actions/runs/8/rerun-failed-jobs"]);
  assert.match(gh.feishuText.at(-1), /runner 失联/);
});

test("不重跑：定时触发、第 2 次尝试、托管 runner、被取消、已被新提交取代的 PR run、故障很久之前的失败", async () => {
  const { gh, tick, at } = setup();
  gh.setRunners("ai-review", 6, 0);
  const t = at();
  gh.runs.plum_backend = [
    failedRun(11, { start: t - 600_000, end: t - 500_000 }), // 故障开始前 8 分钟多就结束了
    failedRun(12, { start: t, end: t + 120_000, event: "schedule" }),
    failedRun(13, { start: t, end: t + 120_000, attempt: 2 }),
    failedRun(14, { start: t, end: t + 120_000, labels: ["ubuntu-24.04"] }),
    failedRun(15, { start: t, end: t + 120_000, conclusion: "cancelled", jobConclusion: "cancelled" }),
    failedRun(16, { start: t, end: t + 120_000, branch: "same" }),
    { ...failedRun(17, { start: t, end: t + 120_000, branch: "same", created: t + 1000 }), status: "in_progress", conclusion: null },
  ];
  gh.setRunners("ai-review", 0);
  for (let i = 0; i < 6; i += 1) await tick();
  assert.deepEqual(reruns(gh), []);
});

test("网络变差时也取消排在 Mac mini 上的 run 并重跑", async () => {
  const { gh, storage, tick, at } = setup();
  gh.setRunners("ai-review", 6, 6);
  gh.runs.plum_chat = [{ id: 21, status: "queued", jobs: [{ status: "queued", labels: ["self-hosted", "ai-review"] }] }];
  await storage.put("net", { degraded: true, goodStreak: 0, recent: [{ ok: false, kbps: 30 }], lastAt: at() + 60_000 });
  await tick();
  assert.ok(gh.calls.includes("POST plum_chat/actions/runs/21/force-cancel"));
  await tick();
  assert.ok(gh.calls.includes("POST plum_chat/actions/runs/21/rerun-failed-jobs"));
});
