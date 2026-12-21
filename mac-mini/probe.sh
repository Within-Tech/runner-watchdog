#!/bin/bash
# Mac mini 网络探测：launchd 每分钟运行一次。经本机代理（与 runner VM 同一出口）从 GitHub 下载 512 KB，
# 把是否成功、字节数和传输耗时上报给 runner-watchdog Worker，由 Worker 判断网络是否变差。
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

out=$(curl -sS -o /dev/null -L -r "0-$((want - 1))" --max-time 20 \
  -w '%{http_code} %{size_download} %{time_total} %{time_starttransfer}' "$asset" 2>&1)
rc=$?
read -r code bytes total ttfb <<< "$(tail -n1 <<< "$out")"
[[ $bytes =~ ^[0-9]+$ ]] || bytes=0
[[ $total =~ ^[0-9.]+$ ]] || total=20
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

# 经代理连 workers.dev 偶尔握手失败（SSL_ERROR_SYSCALL），而同一时刻 GitHub 正常；重试最多 3 次。
# 探测最长 20 秒 + 上报 3×8 秒 + 等待 2×3 秒 = 50 秒，不超过 launchd 的 60 秒间隔。
heartbeat=""
for attempt in 1 2 3; do
  if hb_out=$(curl -sS --max-time 8 -o /dev/null -X POST "$url/heartbeat" \
    -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
    --data "{\"ok\":$ok,\"bytes\":$bytes,\"seconds\":$seconds,\"error\":\"$error\"}" 2>&1); then
    heartbeat=ok
    (( attempt > 1 )) && heartbeat="ok（第 $attempt 次）"
    break
  fi
  heartbeat="失败（$attempt 次，$(head -n1 <<< "$hb_out" | cut -c1-150)）"
  (( attempt < 3 )) && sleep 3
done

# 一行记录探测与上报结果，心跳中断时据此区分是 GitHub 也连不上（代理断了）还是只有 Worker 连不上。
kbps=$(awk -v b="$bytes" -v s="$seconds" 'BEGIN { printf "%d", b / s / 1024 }')
echo "$(date '+%F %T') ok=$ok http=${code:-none} ttfb=$(printf %.2f "$ttfb")s transfer=${seconds}s ${kbps}KB/s heartbeat=$heartbeat${error:+ error=$error}"
