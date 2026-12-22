#!/bin/bash
# Mac mini 网络探测：launchd 每分钟运行一次。经本机代理（与 runner VM 同一出口）做两项探测，
# 对应 CI 里最依赖网络的两类下载，任一项不合格即本次不合格，结果上报给 runner-watchdog Worker 判断网络是否变差：
#   1. 从 GitHub release 下载 512 KB（actions/setup-node 下载 Node 的同一组域名），上报字节数与传输耗时；
#   2. 从 github.com 浅拉取一个固定 tag（actions/checkout 拉代码的同一条路，git smart HTTP）。
# 耗时只算收到首字节之后的传输阶段：跳转、建连和 TLS 经代理要 1.5–4 秒且波动大，
# 算进去会把正常网络测成 100 KB/s 上下而误报；连接卡住单独用首字节超过 10 秒判定。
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
# actions/checkout v4.2.2 浅拉取约 450 KB，12-21 实测正常 1.7–2.0 秒。超过 10 秒或失败算不合格，12 秒强制结束。
git_url=https://github.com/actions/checkout
git_ref=refs/tags/v4.2.2
max_git=10
# Clash（mihomo）控制接口与出口所在的代理组：记录本次探测时组里选中的节点，变差时能看出是哪个节点、有没有切换。
clash_sock=/var/run/clash-verge-service/users/$(id -u)/verge-mihomo.sock
clash_group=%E8%87%AA%E5%8A%A8%E5%88%87%E6%8D%A2 # 「自动切换」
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

# 限速时（约 30 KB/s）512 KB 要 17 秒，15 秒超时同样判不合格。
out=$(curl -sS -o /dev/null -L -r "0-$((want - 1))" --max-time 15 \
  -w '%{http_code} %{size_download} %{time_total} %{time_starttransfer}' "$asset" 2>&1)
rc=$?
read -r code bytes total ttfb <<< "$(tail -n1 <<< "$out")"
[[ $bytes =~ ^[0-9]+$ ]] || bytes=0
[[ $total =~ ^[0-9.]+$ ]] || total=15
[[ $ttfb =~ ^[0-9.]+$ ]] || ttfb=$total
# 传输阶段耗时，至少 1 ms，Worker 要求大于 0。
seconds=$(awk -v t="$total" -v f="$ttfb" 'BEGIN { s = t - f; printf "%.3f", (s < 0.001 ? 0.001 : s) }')
error=""
ok=false
if [[ $rc -ne 0 ]]; then
  error=$(head -n1 <<< "$out" | tr -d '"\\' | cut -c1-150)
elif [[ $code != 206 && $code != 200 ]] || (( bytes < want )); then
  error="HTTP $code，收到 $bytes 字节"
elif awk -v f="$ttfb" -v m="$max_ttfb" 'BEGIN { exit !(f > m) }'; then
  error="首字节 $(printf %.1f "$ttfb") 秒，超过 ${max_ttfb} 秒"
else
  ok=true
fi

node=$(curl -s --max-time 2 --unix-socket "$clash_sock" "http://clash/proxies/$clash_group" 2>/dev/null |
  sed -n 's/.*"now":"\([^"]*\)".*/\1/p' | tr -d '"\\')
node=${node:-unknown}

gdir=$(mktemp -d)
trap 'rm -rf "$gdir"' EXIT
gstart=$(now)
git_out=$( (git init -q "$gdir" &&
  with_timeout $((max_git + 2)) \
    git -c protocol.version=2 -C "$gdir" fetch -q --depth=1 --no-tags "$git_url" "$git_ref") 2>&1)
git_rc=$?
git_s=$(awk -v a="$gstart" -v b="$(now)" 'BEGIN { printf "%.2f", b - a }')
git_error=""
if [[ $git_rc -eq 142 ]]; then
  git_error="git 拉取超过 $((max_git + 2)) 秒未完成"
elif [[ $git_rc -ne 0 ]]; then
  git_error="git 拉取失败：$(head -n1 <<< "$git_out" | tr -d '"\\' | cut -c1-120)"
elif awk -v s="$git_s" -v m="$max_git" 'BEGIN { exit !(s > m) }'; then
  git_error="git 拉取 ${git_s} 秒，超过 ${max_git} 秒"
fi
if [[ -n $git_error ]]; then
  ok=false
  error="${error:+$error；}$git_error"
fi

# 经代理连 workers.dev 偶尔握手失败（SSL_ERROR_SYSCALL），而同一时刻 GitHub 正常；重试最多 3 次。
# 下载最长 15 秒 + git 12 秒 + 上报 3×8 秒 + 等待 2×2 秒 = 55 秒，不超过 launchd 的 60 秒间隔。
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

# 一行记录探测与上报结果，心跳中断时据此区分是 GitHub 也连不上（代理断了）还是只有 Worker 连不上。
kbps=$(awk -v b="$bytes" -v s="$seconds" 'BEGIN { printf "%d", b / s / 1024 }')
echo "$(date '+%F %T') ok=$ok http=${code:-none} ttfb=$(printf %.2f "$ttfb")s transfer=${seconds}s ${kbps}KB/s git=${git_s}s heartbeat=$heartbeat node=\"$node\"${error:+ error=$error}"
