#!/bin/sh
# Exercise the actual runtime user and a disposable tmpfs. No host mounts,
# credentials, port publishing or external network are needed.
set -eu
image=${1:-imdot:local}
docker run --pull=never --rm -i --network=none --read-only --cap-drop=ALL \
  --security-opt no-new-privileges:true \
  --tmpfs /data:rw,noexec,nosuid,nodev,size=8m,mode=0700,uid=1000,gid=1000 \
  --env IMDOT_PUBLIC_HOST=dot.example.invalid \
  --entrypoint /bin/sh "$image" -eu <<'CONTAINER'
umask 077
test "$(id -u)" = 1000
test -r /app/package.json
test ! -w /app/package.json
test -r /app/scripts/check-container.mjs
test ! -w /app/scripts/check-container.mjs
echo '{"version":1,"mcp":{"transport":"http","port":8787,"publicOrigin":"https://dot.example.invalid"}}' > /data/imdot.json
node dist/cli.js --version
node scripts/check-container.mjs --https
node dist/cli.js doctor --offline -c /data/imdot.json
node dist/cli.js start -c /data/imdot.json &
server=$!
trap 'kill -TERM "$server" 2>/dev/null || true' EXIT
node --input-type=module <<'NODE'
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
const origin = "http://127.0.0.1:8787";
const signal = AbortSignal.timeout(10000);
while (!signal.aborted) {
  const response = await fetch(origin + "/mcp", { method: "POST", signal }).catch(() => undefined);
  if (response) {
    assert.equal(response.status, 401);
    assert.match(response.headers.get("www-authenticate"), /^Bearer resource_metadata=/);
    break;
  }
  await delay(100);
}
signal.throwIfAborted();
const response = await fetch(origin + "/.well-known/oauth-authorization-server", { signal });
const metadata = await response.json();
assert.equal(metadata.issuer, "https://dot.example.invalid");
assert.equal(metadata.client_id_metadata_document_supported, true);
assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
NODE
node scripts/check-container.mjs
node dist/cli.js plugin --client-mode cimd -c /data/imdot.json -o /data/test.zip
test -s /data/test.zip
kill -TERM "$server"
wait "$server"
trap - EXIT
echo "✓ 非 root 运行、OAuth 发现、容器健康检查、插件导出和正常停机通过"
CONTAINER
