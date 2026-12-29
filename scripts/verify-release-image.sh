#!/usr/bin/env bash
# Run only against the linux/amd64 release candidate on a disposable volume.
set -euo pipefail

image=${1:?expected image reference}
version=${2:?expected release tag}
test "$(docker run --rm --entrypoint omnirepo "$image" version)" = "$version"
container=$(docker run -d -p 127.0.0.1::8443 "$image")
trap 'docker rm -fv "$container" >/dev/null' EXIT
port=$(docker port "$container" 8443/tcp)
base="https://$port"
curl -kfSs --retry 30 --retry-all-errors --retry-delay 1 "$base/healthz" >/dev/null
curl -kfSs "$base/api/v1/setup/status" | jq -e '.needs_setup == true'
curl -kfSs "$base/" | grep -q 'id="root"'
docker exec "$container" test -s /var/lib/omnirepo/trivy/db/trivy.db
docker exec "$container" test -s /var/lib/omnirepo/trivy/db/metadata.json
