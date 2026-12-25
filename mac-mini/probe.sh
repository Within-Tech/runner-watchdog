#!/bin/bash
# Mac mini 网络探测：launchd 每分钟运行一次。经本机代理（与 runner VM 同一出口）做两项探测，
# 对应 CI 里最依赖网络的两类下载，任一项不合格即本次不合格：
#   1. 从 GitHub release 下载 512 KB（actions/setup-node 下载 Node 的同一组域名），速度低于 100 KB/s 不合格；
#   2. 从 github.com 浅拉取一个固定 tag（actions/checkout 拉代码的同一条路，git smart HTTP）；
#   3. 与 runner 连接的 Actions 服务完成 HTTPS 握手（broker 等任务、pipelines 建会话）。12-23 22:51–23:01
#      所有 runner 连 pipelines 报 SSL 错误掉线 10 分钟，而下载与 git 探测都正常。
# 下载速度只算收到首字节之后的传输阶段：跳转、建连和 TLS 经代理要 1.5–4 秒且波动大，
# 算进去会把正常网络测成 100 KB/s 上下而误报；连接卡住单独用首字节超过 10 秒判定。
#
# 不合格时先在本机换代理节点：把 Clash「自动切换」临时固定到延迟最低、近 1 小时没判过慢的另一个节点，
# 立即用新节点再测；新节点合格就上报合格，Worker 不必切 runner。换了仍不合格（宽带或代理服务整体出问题）
# 才上报不合格，由 Worker 按「3 次里 2 次不合格」切到 GitHub 托管 runner。固定 60 分钟后解除，恢复按延迟自动选。
# 需要：~/.config/plum-runner/watchdog-url（Worker 地址）、~/.config/plum-runner/watchdog-token（HEARTBEAT_TOKEN）。
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"

conf=$HOME/.config/plum-runner
# launchd 把本脚本的输出追加到这里（见 plist）；每次运行写一行结果，超过 1 MB（约一周）轮转，只留一份旧的。
log=$HOME/Library/Logs/plum-runner/probe.log
if [[ -f $log ]] && (( $(wc -c < "$log") > 1048576 )); then mv -f "$log" "$log.1"; fi
url=$(cat "$conf/watchdog-url")
token=$(cat "$conf/watchdog-token")
# GitHub release 资产，与 actions/setup-node 下载 Node 走同一组域名（github.com → release-assets.githubusercontent.com）。
asset=https://github.com/actions/node-versions/releases/download/22.24.0-48338058216/node-22.24.0-linux-arm64.tar.gz
want=524288
max_ttfb=10
min_kbps=100
# actions/checkout v4.2.2 浅拉取约 450 KB，12-21 实测正常 1.7–2.0 秒。超过 10 秒或失败算不合格。
git_url=https://github.com/actions/checkout
git_ref=refs/tags/v4.2.2
max_git=10
# runner 连接的 Actions 服务。pipelines 的主机名按组织分配，从 runner 最新的诊断日志里读，读不到用已知值。
pipelines_url=$(grep -ahoE 'https://pipelines[a-z0-9]+\.actions\.githubusercontent\.com' \
  $(ls -t "$HOME"/android-runner/_diag/Runner_*.log "$HOME"/ios-runner/_diag/Runner_*.log 2>/dev/null | head -1) 2>/dev/null | head -1)
actions_urls="https://broker.actions.githubusercontent.com/ ${pipelines_url:-https://pipelinesghubeus12.actions.githubusercontent.com}/"
# Clash（mihomo）控制接口与出口所在的代理组。
clash_sock=/var/run/clash-verge-service/users/$(id -u)/verge-mihomo.sock
clash_group=%E8%87%AA%E5%8A%A8%E5%88%87%E6%8D%A2 # 「自动切换」
# 换节点：固定多久后解除；判过慢的节点多久内不再选；一次运行里最多换几次、过了多少秒不再换。
fix_ttl=3600
slow_ttl=3600
max_switch=2
switch_deadline=40
fixed_file=$conf/node-fixed-at
slow_file=$conf/slow-nodes # 每行「时间戳<TAB>节点名」
# 不读本机 git 配置（insteadOf、凭据助手等），也不弹交互提示。
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
now() { perl -MTime::HiRes=time -e 'printf "%.3f", time'; }
# 限时运行命令，超时返回 142。命令放进单独的进程组、超时整组结束：只杀 git 主进程时，
# 负责网络的子进程 git-remote-https 还占着输出管道，命令替换会一直等下去。
with_timeout() {
  perl -e '
    my $t = shift;
    my $pid = fork // exit 127;
    if ($pid == 0) { setpgrp(0, 0); exec @ARGV; exit 127 }
    $SIG{ALRM} = sub { kill "KILL", -$pid; waitpid $pid, 0; exit 142 };
    alarm $t;
    waitpid $pid, 0;
    exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
  ' "$@"
}
clash() { curl -s --max-time 3 --unix-socket "$clash_sock" "$@"; }

# 探测一次当前出口，设置 ok、error、code、bytes、seconds、ttfb、kbps、git_s、actions_s。
# 参数：下载超时秒数、git 强制结束秒数、Actions 服务每个地址的超时秒数（判定仍按 max_ttfb、max_git、min_kbps）。
probe() {
  local dl_timeout=$1 git_timeout=$2 act_timeout=$3 out rc total git_out git_rc gstart gdir git_error="" u a_out a_rc a_err=""
  out=$(curl -sS -o /dev/null -L -r "0-$((want - 1))" --max-time "$dl_timeout" \
    -w '%{http_code} %{size_download} %{time_total} %{time_starttransfer}' "$asset" 2>&1)
  rc=$?
  read -r code bytes total ttfb <<< "$(tail -n1 <<< "$out")"
  [[ $bytes =~ ^[0-9]+$ ]] || bytes=0
  [[ $total =~ ^[0-9.]+$ ]] || total=$dl_timeout
  [[ $ttfb =~ ^[0-9.]+$ ]] || ttfb=$total
  # 传输阶段耗时，至少 1 ms，Worker 要求大于 0。
  seconds=$(awk -v t="$total" -v f="$ttfb" 'BEGIN { s = t - f; printf "%.3f", (s < 0.001 ? 0.001 : s) }')
  kbps=$(awk -v b="$bytes" -v s="$seconds" 'BEGIN { printf "%d", b / s / 1024 }')
  error=""
  ok=false
  if [[ $rc -ne 0 ]]; then
    error=$(head -n1 <<< "$out" | tr -d '"\\' | cut -c1-150)
  elif [[ $code != 206 && $code != 200 ]] || (( bytes < want )); then
    error="HTTP ${code}，收到 ${bytes} 字节"
  elif awk -v f="$ttfb" -v m="$max_ttfb" 'BEGIN { exit !(f > m) }'; then
    error="首字节 $(printf %.1f "$ttfb") 秒，超过 ${max_ttfb} 秒"
  elif (( kbps < min_kbps )); then
    error="下载 ${kbps} KB/s，低于 ${min_kbps} KB/s"
  else
    ok=true
  fi

  gdir=$(mktemp -d)
  gstart=$(now)
  git_out=$( (git init -q "$gdir" &&
    with_timeout "$git_timeout" \
      git -c protocol.version=2 -C "$gdir" fetch -q --depth=1 --no-tags "$git_url" "$git_ref") 2>&1)
  git_rc=$?
  rm -rf "$gdir"
  git_s=$(awk -v a="$gstart" -v b="$(now)" 'BEGIN { printf "%.2f", b - a }')
  if [[ $git_rc -eq 142 ]]; then
    git_error="git 拉取超过 ${git_timeout} 秒未完成"
  elif [[ $git_rc -ne 0 ]]; then
    git_error="git 拉取失败：$(head -n1 <<< "$git_out" | tr -d '"\\' | cut -c1-120)"
  elif awk -v s="$git_s" -v m="$max_git" 'BEGIN { exit !(s > m) }'; then
    git_error="git 拉取 ${git_s} 秒，超过 ${max_git} 秒"
  fi
  if [[ -n $git_error ]]; then
    ok=false
    error="${error:+${error}；}${git_error}"
  fi

  # 能完成 TLS 握手、拿到任何 HTTP 响应（正常是 404）就算连得上。
  actions_s=""
  for u in $actions_urls; do
    a_out=$(curl -sS -o /dev/null --max-time "$act_timeout" -w '%{time_total}' "$u" 2>&1)
    a_rc=$?
    if [[ $a_rc -eq 0 ]]; then
      actions_s="${actions_s:+${actions_s}/}$(printf %.2f "$a_out")"
    else
      actions_s="${actions_s:+${actions_s}/}x"
      a_err="${a_err:+${a_err}；}Actions 服务 $(sed -E 's#https://([^/]+)/.*#\1#' <<< "$u") 连不上：$(head -n1 <<< "$a_out" | tr -d '"\\' | cut -c1-100)"
    fi
  done
  if [[ -n $a_err ]]; then
    ok=false
    error="${error:+${error}；}${a_err}"
  fi
}

current_node() {
  clash "http://clash/proxies/$clash_group" 2>/dev/null | sed -n 's/.*"now":"\([^"]*\)".*/\1/p' | tr -d '"\\'
}

# 组里延迟最低、可用、不是当前节点、近 slow_ttl 秒内没判过慢的节点；没有则输出空。
# 自建节点（light1）经 proxy-provider「within」加入组，不在 /proxies 里，要从 /providers/proxies 一起找。
pick_node() {
  local cur=$1 px pv
  px=$(mktemp) pv=$(mktemp)
  clash "http://clash/proxies" > "$px" 2>/dev/null
  clash "http://clash/providers/proxies" > "$pv" 2>/dev/null
  python3 -c '
import json, sys, time
cur, px, pv, slow_file, slow_ttl = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], float(sys.argv[5])
slow = set()
try:
    for line in open(slow_file):
        t, _, n = line.rstrip("\n").partition("\t")
        if time.time() - float(t) < slow_ttl: slow.add(n)
except OSError:
    pass
p = json.load(open(px))["proxies"]
try:
    for prov in json.load(open(pv))["providers"].values():
        for x in prov.get("proxies") or []:
            p.setdefault(x["name"], x)
except (OSError, ValueError, KeyError):
    pass
best = []
for n in p.get("自动切换", {}).get("all", []):
    x = p.get(n)
    if not x or n == cur or n in slow or not x.get("alive"): continue
    h = x.get("history") or []
    d = h[-1].get("delay", 0) if h else 0
    if d > 0: best.append((d, n))
print(min(best)[1] if best else "")
' "$cur" "$px" "$pv" "$slow_file" "$slow_ttl"
  rm -f "$px" "$pv"
}

json_name() { python3 -c 'import json, sys; print(json.dumps({"name": sys.argv[1]}))' "$1"; }

start=$(now)
node=$(current_node)
node=${node:-unknown}

# 固定超过 fix_ttl 就解除，恢复按延迟自动选（Clash 重启也会清掉固定，这里删除是幂等的）。
switch=""
if [[ -f $fixed_file ]] && (( $(date +%s) - $(cat "$fixed_file") > fix_ttl )); then
  clash -o /dev/null -X DELETE "http://clash/proxies/$clash_group"
  rm -f "$fixed_file"
  switch="解除固定；"
  node=$(current_node)
  node=${node:-unknown}
fi

probe 15 12 8
first_error=$error

# 当前节点不合格：记为慢节点，换到另一个节点并立即复测。
tries=0
while [[ $ok != true && $node != unknown && $tries -lt $max_switch ]] &&
  awk -v a="$start" -v b="$(now)" -v d="$switch_deadline" 'BEGIN { exit !(b - a < d) }'; do
  printf '%s\t%s\n' "$(date +%s)" "$node" >> "$slow_file"
  next=$(pick_node "$node")
  [[ -z $next ]] && { switch="${switch}没有可换的节点；"; break; }
  code_put=$(clash -o /dev/null -w '%{http_code}' -X PUT "http://clash/proxies/$clash_group" \
    -H 'Content-Type: application/json' --data "$(json_name "$next")")
  [[ $code_put == 204 ]] || { switch="${switch}固定到 ${next} 失败（HTTP ${code_put}）；"; break; }
  date +%s > "$fixed_file"
  switch="${switch}${node} → ${next}；"
  node=$next
  tries=$((tries + 1))
  sleep 1
  probe 8 8 6
done
# 只保留近 slow_ttl 秒的慢节点记录。
if [[ -f $slow_file ]]; then
  awk -F'\t' -v now="$(date +%s)" -v ttl="$slow_ttl" 'now - $1 < ttl' "$slow_file" > "$slow_file.tmp" &&
    mv -f "$slow_file.tmp" "$slow_file"
fi
# 换过节点但最终合格：上报合格；仍不合格：带上最初的原因，便于 Worker 通知里看出发生了什么。
if [[ -n $switch && $ok != true && -n $first_error ]]; then
  error="${first_error}；已换节点仍不合格：${error}"
fi

# 经代理连 workers.dev 偶尔握手失败（SSL_ERROR_SYSCALL），而同一时刻 GitHub 正常；重试最多 3 次。
heartbeat=""
for attempt in 1 2 3; do
  if hb_out=$(curl -sS --max-time 8 -o /dev/null -X POST "$url/heartbeat" \
    -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    --data "{\"ok\":$ok,\"bytes\":$bytes,\"seconds\":$seconds,\"error\":\"$error\",\"node\":\"$node\"}" 2>&1); then
    heartbeat=ok
    (( attempt > 1 )) && heartbeat="ok（第 $attempt 次）"
    break
  fi
  heartbeat="失败（$attempt 次，$(head -n1 <<< "$hb_out" | cut -c1-150)）"
  (( attempt < 3 )) && sleep 2
done

# 一行记录探测、换节点与上报结果。
echo "$(date '+%F %T') ok=$ok http=${code:-none} ttfb=$(printf %.2f "$ttfb")s transfer=${seconds}s ${kbps}KB/s git=${git_s}s actions=${actions_s}s heartbeat=$heartbeat node=\"$node\"${switch:+ switch=\"$switch\"}${error:+ error=$error}"
