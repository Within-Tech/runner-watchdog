// runner-watchdog Worker 入口。
//   定时触发：cron 每分钟一次（Cloudflare 的最短间隔），每次在第 0、15、30、45 秒各调用一次
//   Controller.tick()，按 runner 在线、空闲槽位与 Mac mini 网络决定组织变量。
//   POST /heartbeat：Mac mini 上报到 GitHub 的探测结果。
//   GET  /status：查看当前状态。
//   GET  /health：不需鉴权，供 Uptime Kuma 探活；最近一次完全成功的检查在 HEALTHY_WITHIN_MS 内则 200，否则 503。
// /heartbeat 与 /status 要 Authorization: Bearer <HEARTBEAT_TOKEN>。
// 状态放在单个 Durable Object 里：心跳每分钟写一次，KV 免费额度不够；单实例也保证只有一个决策方。

import { DurableObject } from "cloudflare:workers";
import { networkHealth, updateNetwork } from "./decide.js";
import { runTick, stateKey } from "./tick.js";

export class Controller extends DurableObject {
  async tick() {
    // 上一轮（排队救援时可能较慢）还没跑完就跳过，避免两轮同时改变量。
    if (this.busyUntil && Date.now() < this.busyUntil) return { skipped: true };
    this.busyUntil = Date.now() + 5 * 60 * 1000;
    try {
      const result = await runTick({ env: this.env, storage: this.ctx.storage });
      if (result.errors === 0) await this.ctx.storage.put("lastOkAt", Date.now());
      return result;
    } catch (e) {
      console.log(JSON.stringify({ tick_error: String(e?.stack ?? e) }));
      return { error: String(e) };
    } finally {
      this.busyUntil = 0;
    }
  }

  async heartbeat(sample) {
    const next = updateNetwork(await this.ctx.storage.get("net"), sample, Date.now());
    await this.ctx.storage.put("net", next);
    return next;
  }

  async health() {
    const lastOkAt = await this.ctx.storage.get("lastOkAt");
    const age = lastOkAt == null ? null : Math.round((Date.now() - lastOkAt) / 1000);
    return { ok: age != null && age * 1000 <= HEALTHY_WITHIN_MS, last_ok_seconds_ago: age };
  }

  async status() {
    const now = Date.now();
    const net = await this.ctx.storage.get("net");
    const dry = this.env.DRY_RUN === "true";
    return {
      now: new Date(now).toISOString(),
      dry_run: dry,
      paused: this.env.PAUSED ?? "",
      network: { ...networkHealth(net, now), ...net },
      groups: (await this.ctx.storage.get(stateKey(dry))) ?? {},
    };
  }
}

// 每分钟检查几次。改这里即可调整间隔；离线判断按时长计，不受影响。
const TICKS_PER_MINUTE = 4;
// 这么久没有一次完全成功的检查（任何一组报错都不算成功）就判不健康：偶发一两次 GitHub 5xx 不报警，
// Worker 停摆、token 失效或持续报错时 3 分钟内报警。
const HEALTHY_WITHIN_MS = 3 * 60 * 1000;

const controller = (env) => env.CONTROLLER.get(env.CONTROLLER.idFromName("controller"));

function authorized(request, token) {
  if (!token) return false;
  const got = new TextEncoder().encode(request.headers.get("Authorization") ?? "");
  const want = new TextEncoder().encode(`Bearer ${token}`);
  return got.byteLength === want.byteLength && crypto.subtle.timingSafeEqual(got, want);
}

function parseSample(body) {
  if (typeof body?.ok !== "boolean") return null;
  const bytes = Number(body.bytes);
  const seconds = Number(body.seconds);
  if (!Number.isFinite(bytes) || !Number.isFinite(seconds) || bytes < 0 || seconds < 0) return null;
  return { ok: body.ok, bytes, seconds, error: typeof body.error === "string" ? body.error.slice(0, 200) : "" };
}

export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        for (let i = 0; i < TICKS_PER_MINUTE; i += 1) {
          if (i > 0) await scheduler.wait(60000 / TICKS_PER_MINUTE);
          await controller(env).tick();
        }
      })(),
    );
  },

  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/health") {
      const health = await controller(env).health();
      return Response.json(health, { status: health.ok ? 200 : 503 });
    }
    if (!authorized(request, env.HEARTBEAT_TOKEN)) return new Response("unauthorized\n", { status: 401 });
    if (request.method === "POST" && pathname === "/heartbeat") {
      const sample = parseSample(await request.json().catch(() => null));
      if (!sample) return new Response("bad heartbeat\n", { status: 400 });
      const net = await controller(env).heartbeat(sample);
      return Response.json({ degraded: net.degraded });
    }
    if (request.method === "GET" && pathname === "/status") {
      return Response.json(await controller(env).status());
    }
    return new Response("not found\n", { status: 404 });
  },
};
