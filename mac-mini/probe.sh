#!/bin/bash
# Mac mini 网络探测：launchd 每分钟运行一次。经本机代理（与 runner VM 同一出口）从 GitHub 下载 512 KB，
# 把是否成功、字节数和耗时上报给 runner-watchdog Worker，由 Worker 判断网络是否变差。
# 需要：~/.config/plum-runner/watchdog-url（Worker 地址）、~/.config/plum-runner/watchdog-token（HEARTBEAT_TOKEN）。
set -uo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"

conf=$HOME/.config/plum-runner
url=$(cat "$conf/watchdog-url")
token=$(cat "$conf/watchdog-token")
# GitHub release 资产，与 actions/setup-node 下载 Node 走同一组域名（github.com → release-assets.githubusercontent.com）。
asset=https://github.com/actions/node-versions/releases/download/22.24.0-48338058216/node-22.24.0-linux-arm64.tar.gz
want=524288

out=$(curl -sS -o /dev/null -L -r "0-$((want - 1))" --max-time 20 \
  -w '%{http_code} %{size_download} %{time_total}' "$asset" 2>&1)
rc=$?
read -r code bytes seconds <<< "$(tail -n1 <<< "$out")"
error=""
ok=false
if [[ $rc -ne 0 ]]; then
  error=$(head -n1 <<< "$out" | tr -d '"\\' | cut -c1-150)
elif [[ $code != 206 && $code != 200 ]] || (( ${bytes%.*} < want )); then
  error="HTTP $code，收到 $bytes 字节"
else
  ok=true
fi
[[ $bytes =~ ^[0-9]+$ ]] || bytes=0
[[ $seconds =~ ^[0-9.]+$ ]] || seconds=20

curl -sS --max-time 10 -o /dev/null -X POST "$url/heartbeat" \
  -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
  --data "{\"ok\":$ok,\"bytes\":$bytes,\"seconds\":$seconds,\"error\":\"$error\"}" ||
  echo "$(date '+%F %T') 心跳上报失败" >&2
