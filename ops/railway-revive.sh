#!/usr/bin/env bash
# ReplyMind: bring the Railway server back on its OLD address, so extension
# 2.1.4 (which calls replymind-backend-production-f636.up.railway.app) works again.
# Run only after the Railway balance is paid and the Hobby plan is on.
#
#   ops/railway-revive.sh            # revival build 09715ba = live API + admin gate fails closed + 15 free/month
#   ops/railway-revive.sh <sha>      # any other full commit sha (e.g. the v2.2.0 release)
#
# Already done on 19.12 (no deploy): JWT_SECRET + ADMIN_SECRET rotated (vault
# replymind.jwt_secret / replymind.admin_secret; old ones kept as *_pre1912 for undo),
# SENTRY_DSN set, the database's public TCP port removed.
# Never pushes main (main auto-deploys).
set -euo pipefail
R="${RAILWAY_BIN:-$HOME/.npm-global/bin/railway}"
export RAILWAY_CALLER=replymind-revive RAILWAY_AGENT_SESSION="rm-revive-$(date +%s)"
P=beb3ff2b-688a-49c2-b4a8-e878357332cc        # project agile-celebration
E=d9817eef-bdb6-45ea-ac18-4777ee02f04e        # production
PG=67511732-167e-49a6-9101-1a7bfc33135c       # Postgres (volume postgres-volume)
BE=825ea253-aac5-43cf-b2c5-8380f5f71b04       # replymind-backend
SHA="${1:-09715ba052939df331ecf24806d2f4d45ab50706}"
URL=https://replymind-backend-production-f636.up.railway.app

deploy() { # $1 service id, $2 optional commit sha -> prints deployment id
  local q v
  if [ -n "${2:-}" ]; then
    q='mutation($s:String!,$e:String!,$c:String!){ serviceInstanceDeployV2(serviceId:$s, environmentId:$e, commitSha:$c) }'
    v="{\"s\":\"$1\",\"e\":\"$E\",\"c\":\"$2\"}"
  else
    q='mutation($s:String!,$e:String!){ serviceInstanceDeployV2(serviceId:$s, environmentId:$e) }'
    v="{\"s\":\"$1\",\"e\":\"$E\"}"
  fi
  "$R" api "$q" --variables "$v" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["data"]["serviceInstanceDeployV2"]) if d.get("data") else sys.exit("deploy refused: "+json.dumps(d)[:300])'
}
wait_ok() { # $1 deployment id
  for i in $(seq 1 90); do
    s=$("$R" api 'query($id:String!){ deployment(id:$id){ status } }' --variables "{\"id\":\"$1\"}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["deployment"]["status"])')
    case "$s" in SUCCESS) echo "  $1 SUCCESS"; return 0;; FAILED|CRASHED|REMOVED|SKIPPED) echo "  $1 $s"; return 1;; esac
    sleep 10
  done; echo "  $1 still $s after 15 min"; return 1
}

echo "1) Postgres"; d=$(deploy "$PG"); wait_ok "$d"
echo "2) backend at $SHA"; d=$(deploy "$BE" "$SHA"); wait_ok "$d"
echo "3) checks on the old address"
curl -s -o /dev/null -w "  /health %{http_code}\n" --max-time 20 "$URL/health"
curl -s -o /dev/null -w "  login with a wrong password %{http_code} (401 = database answers)\n" --max-time 20 -H 'content-type: application/json' -d '{"email":"nobody-revive-check@example.com","password":"wrong-password-123"}' "$URL/api/auth/login"
