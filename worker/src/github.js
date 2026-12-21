// GitHub API 封装。每次运行有请求预算（Workers 免费版每次调用最多 50 个子请求），用完抛 BudgetExceeded，
// 调用方据此把剩余工作留到下一分钟。dry 为真时写操作只记日志。

export class BudgetExceeded extends Error {}

export function makeGitHub({ token, org, dry = false, budget = 40, fetchImpl = fetch, log = console.log }) {
  let used = 0;
  let orgVars; // 本轮读到的组织变量，按需读一次

  async function call(method, path, body) {
    if (used >= budget) throw new BudgetExceeded(`超过本轮 ${budget} 个请求的预算`);
    used += 1;
    const res = await fetchImpl(`https://api.github.com/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "runner-watchdog",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { message: text.slice(0, 200) };
    }
    return { status: res.status, json };
  }

  async function expect(method, path, body, ok = [200]) {
    const r = await call(method, path, body);
    if (!ok.includes(r.status)) {
      throw new Error(`${method} ${path} 返回 ${r.status}：${r.json?.message ?? ""}`);
    }
    return r;
  }

  async function mutate(method, path, body, ok) {
    if (dry) {
      log(JSON.stringify({ dry_run: true, method, path, body }));
      return { status: ok[0], json: null };
    }
    return expect(method, path, body, ok);
  }

  const varsPath = `orgs/${org}/actions/variables`;

  return {
    used: () => used,

    async listRunners() {
      const all = [];
      for (let page = 1; ; page += 1) {
        const { json } = await expect("GET", `orgs/${org}/actions/runners?per_page=100&page=${page}`);
        all.push(...json.runners);
        if (json.runners.length < 100) return all;
      }
    },

    // 删除前记下变量的值与可见范围（selected 时含仓库 id），供原样重建；变量不存在时返回 null。
    // 用列表接口读：没有 Variables 权限时直接报错，不会把 404 误当成「未设置」。
    async snapshotVar(name) {
      if (!orgVars) {
        const { json } = await expect("GET", `${varsPath}?per_page=30`);
        orgVars = json.variables;
      }
      const v = orgVars.find((x) => x.name === name);
      if (!v) return null;
      const body = { name: v.name, value: v.value, visibility: v.visibility };
      if (v.visibility === "selected") {
        const { json } = await expect("GET", `${varsPath}/${name}/repositories?per_page=100`);
        body.selected_repository_ids = json.repositories.map((r) => r.id);
      }
      return body;
    },

    async deleteVar(name) {
      await mutate("DELETE", `${varsPath}/${name}`, undefined, [204, 404]);
    },

    // 按记录重建；已被人手动加回（409）时覆盖为记录的值。
    async restoreVar(body) {
      const r = await mutate("POST", varsPath, body, [201, 409]);
      if (r.status === 409) await mutate("PATCH", `${varsPath}/${body.name}`, body, [204]);
    },

    async listRuns(repo, status) {
      const r = await call("GET", `repos/${org}/${repo}/actions/runs?status=${status}&per_page=50`);
      if (r.status === 404) return []; // 仓库改名、删除或无权限
      if (r.status !== 200) throw new Error(`列出 ${repo} 的 run 失败：${r.status}`);
      return r.json.workflow_runs;
    },

    // 最近创建的 run（含进行中的），用于找失败的 run 并判断是否已被更新的提交取代。
    async listRecentRuns(repo, since) {
      const created = encodeURIComponent(`>=${new Date(since).toISOString()}`);
      const r = await call("GET", `repos/${org}/${repo}/actions/runs?per_page=100&created=${created}`);
      if (r.status === 404) return [];
      if (r.status !== 200) throw new Error(`列出 ${repo} 的 run 失败：${r.status}`);
      return r.json.workflow_runs;
    },

    // job 是否因 runner 失联或被关停而失败（GitHub 写在 job 的 annotation 里）。
    async runnerLost(repo, jobId) {
      const r = await call("GET", `repos/${org}/${repo}/check-runs/${jobId}/annotations?per_page=50`);
      if (r.status !== 200) return false;
      return r.json.some((a) => /lost communication with the server|received a shutdown signal/i.test(a.message ?? ""));
    },

    async listJobs(repo, id) {
      const { json } = await expect("GET", `repos/${org}/${repo}/actions/runs/${id}/jobs?filter=latest&per_page=100`);
      return json.jobs;
    },

    async getRun(repo, id) {
      const { json } = await expect("GET", `repos/${org}/${repo}/actions/runs/${id}`);
      return json;
    },

    // 调用 reusable workflow 的 run 普通取消常取消不掉，直接 force-cancel。
    async forceCancel(repo, id) {
      await mutate("POST", `repos/${org}/${repo}/actions/runs/${id}/force-cancel`, undefined, [202]);
    },

    // 只重跑失败或被取消的 job；不行（如 startup_failure）再整个重跑。
    async rerun(repo, id) {
      const r = await (dry
        ? mutate("POST", `repos/${org}/${repo}/actions/runs/${id}/rerun-failed-jobs`, undefined, [201])
        : call("POST", `repos/${org}/${repo}/actions/runs/${id}/rerun-failed-jobs`));
      if (r.status !== 201) await mutate("POST", `repos/${org}/${repo}/actions/runs/${id}/rerun`, undefined, [201]);
    },
  };
}
