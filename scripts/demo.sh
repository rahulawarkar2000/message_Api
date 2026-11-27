#!/usr/bin/env bash
# Usage: ./scripts/demo.sh [base_url]   (server must be running)
# Add WEBHOOK_SECRET=... in the environment if the server enforces it.
set -euo pipefail
BASE="${1:-http://localhost:3000}"
H=(-H 'content-type: application/json')
[ -n "${WEBHOOK_SECRET:-}" ] && H+=(-H "x-webhook-secret: $WEBHOOK_SECRET")
j() { node -pe "JSON.parse(require('fs').readFileSync(0))$1"; }

echo "# 1. create message"
ID=$(curl -s -X POST "$BASE/api/v1/messages" -H 'content-type: application/json' -H 'x-tenant-id: tenant-a' \
  -d '{"tenantId":"tenant-a","conversationId":"conv-100","to":"+919876543210","text":"Your Order has shipped"}' | j .data.id)
echo "message id: $ID"

wh() { curl -s -w '  (HTTP %{http_code})\n' -X POST "$BASE/api/v1/webhooks/provider" "${H[@]}" \
  -d "{\"eventId\":\"$1\",\"messageId\":\"$ID\",\"status\":\"$2\",\"occurredAt\":\"$3\"}"; }

echo "# 2. DELIVERED arrives first"; wh evt-001 DELIVERED 2026-10-16T08:30:00.000Z
echo "# 3. duplicate of evt-001 (no new effect)"; wh evt-001 DELIVERED 2026-10-16T08:30:00.000Z
echo "# 4. late SENT (out of order, ignored for status, backfills sentAt)"; wh evt-002 SENT 2026-10-16T08:00:00.000Z
echo "# 5. FAILED after DELIVERED (invalid transition)"; wh evt-003 FAILED 2026-10-16T09:00:00.000Z
echo "# 6. unknown message"; curl -s -w '  (HTTP %{http_code})\n' -X POST "$BASE/api/v1/webhooks/provider" "${H[@]}" \
  -d '{"eventId":"evt-404","messageId":"msg-nope","status":"SENT","occurredAt":"2026-10-16T08:00:00.000Z"}'
echo "# 7. invalid payload"; curl -s -w '  (HTTP %{http_code})\n' -X POST "$BASE/api/v1/webhooks/provider" "${H[@]}" -d '{"eventId":"x","status":"NOPE"}'
echo "# 8. read message"; curl -s "$BASE/api/v1/messages/$ID" -H 'x-tenant-id: tenant-a'; echo
echo "# 9. other tenant cannot see it"; curl -s -w '  (HTTP %{http_code})\n' "$BASE/api/v1/messages/$ID" -H 'x-tenant-id: tenant-b'
echo "# 10. conversation history"; curl -s "$BASE/api/v1/conversations/conv-100/messages?limit=20" -H 'x-tenant-id: tenant-a'; echo
echo "# 11. health / metrics"; curl -s "$BASE/health"; echo; curl -s "$BASE/metrics"; echo
