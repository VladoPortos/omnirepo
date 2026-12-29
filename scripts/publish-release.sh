#!/usr/bin/env bash
set -euo pipefail

# Export the exact verified image with a short local tag. This works without
# registry credentials and on machines with no outbound network access.
archive=omnirepo-linux-amd64.tar.gz
local_image="omnirepo:$IMAGE_VERSION"
docker tag "$IMAGE@$IMAGE_DIGEST" "$local_image"
docker save "$local_image" | gzip -1 > "$archive"
sha256sum "$archive" > "$archive.sha256"

# Promote aliases only after boot and archive creation succeed. Preserve the
# original manifest digest instead of wrapping a single platform in an index.
tags=("$IMAGE_VERSION")
if [[ "$IS_SERIES_LATEST" == true ]]; then tags+=("$IMAGE_SERIES"); fi
if [[ "$IS_LATEST" == true ]]; then tags+=(latest); fi
for alias in "${tags[@]:1}"; do
  docker buildx imagetools create --prefer-index=false -t "$IMAGE:$alias" "$IMAGE@$IMAGE_DIGEST"
done

# An empty config can still auto-detect a desktop credential helper.
anon=$(mktemp -d)
trap 'rm -f "$anon/config.json"; rmdir --ignore-fail-on-non-empty "$anon"' EXIT
printf '%s\n' '{"auths":{"https://index.docker.io/v1/":{}}}' > "$anon/config.json"
public=true
for tag in "${tags[@]}"; do
  ref="$IMAGE:$tag"
  if ! docker --config "$anon" pull "$ref"; then
    public=false
    echo "::warning::Could not confirm anonymous pull for $ref. Publishing the verified Docker archive as the installation method."
    docker pull "$ref"
  fi
  docker image inspect "$ref" | jq -e --arg digest "$IMAGE@$IMAGE_DIGEST" '.[0].RepoDigests | index($digest) != null'
  test "$(docker image inspect "$ref" --format '{{.Id}}')" = "$(docker image inspect "$local_image" --format '{{.Id}}')"
done

notes="$RUNNER_TEMP/omnirepo-release.md"
base="https://github.com/$GITHUB_REPOSITORY/releases/download/$RELEASE_TAG"
cat > "$notes" <<NOTES
OmniRepo $RELEASE_TAG serves OCI, RPM, APT, PyPI, Helm, Go, npm, Maven, Git, S3 and RAW artifacts from one self-hosted container.

[What's changed](https://github.com/$GITHUB_REPOSITORY/blob/$RELEASE_TAG/CHANGELOG.md)

Search findings by advisory or package, filter for available fixes, and open individual platform reports. The Docker archive below also provides a public installation path for [issue #134](https://github.com/$GITHUB_REPOSITORY/issues/134).

### Install without signing in

Download the Linux amd64 Docker image and checksum below. For an offline installation, transfer both files to the target host before loading the image.

\`\`\`bash
curl -fLO $base/$archive
curl -fLO $base/$archive.sha256
sha256sum -c $archive.sha256 && docker load -i $archive
docker run -d --name omnirepo -p 8080:8080 -p 8443:8443 -v omnirepo-data:/var/lib/omnirepo $local_image
\`\`\`

Open https://localhost:8443/setup on the Docker host and create the first administrator. The initial certificate is self-signed.

### Container registry

Registry digest \`$IMAGE_DIGEST\`.
NOTES
if [[ "$public" == true ]]; then
  printf '\nVerified anonymous pull for every published tag.\n' >> "$notes"
else
  printf '\nRegistry access may require sign-in and package permission. Use the public download above if GHCR denies access.\n' >> "$notes"
fi
for tag in "${tags[@]}"; do
  printf '\n- \140%s:%s\140\n' "$IMAGE" "$tag" >> "$notes"
done

flags=(--latest=false)
if [[ "$IS_PRERELEASE" == true ]]; then
  flags+=(--prerelease)
elif [[ "$IS_LATEST" == true ]]; then
  flags=(--latest)
fi
gh release create "$RELEASE_TAG" --verify-tag --title "OmniRepo $RELEASE_TAG" \
  --notes-file "$notes" "${flags[@]}" "$archive" "$archive.sha256"
