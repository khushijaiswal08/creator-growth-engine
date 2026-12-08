#!/bin/bash
# Usage (only ever run by the deploy key, as root, through sudo): deploy-setu.sh <image-tag>
# Updates Creator Setu on the Droplet to that image, waits until it says healthy, and goes back to the last good version if
# it isn't healthy in time. Same pattern as /opt/flowmerce/deploy-flowmerce.sh.
# There is ONE app container, so a deploy stops the old one and then starts the new one: Setu is unavailable for about a
# minute. The scheduler container (setu-ticks) is switched to the same image.
# Also the way to make a changed /opt/setu/.env take effect: run it again with the tag in /opt/setu/.last_good.
set -euo pipefail
[[ "${1:-}" =~ ^[a-zA-Z0-9._-]+$ ]] || { echo "bad tag"; exit 1; }
cd /opt/setu

NEW="$1"
OLD="$(cat .last_good 2>/dev/null || true)"
CONTAINER=setu
IMAGE=ghcr.io/ravikumar7357/creator-setu
WAIT_SECONDS=300

is_healthy() {
  [ "$(docker inspect --format '{{.State.Health.Status}}' "$CONTAINER" 2>/dev/null)" = "healthy" ]
}

export IMAGE_TAG="$NEW"
docker compose pull
docker compose up -d

waited=0
until is_healthy; do
  if [ "$waited" -ge "$WAIT_SECONDS" ]; then
    if [ -n "$OLD" ]; then
      IMAGE_TAG="$OLD" docker compose up -d
      echo "failed: not healthy after ${WAIT_SECONDS}s, rolled back to $OLD"
    else
      # First deploy and it never came up: stop it, so a restarting container doesn't eat the Droplet's memory.
      docker compose down
      echo "failed: not healthy after ${WAIT_SECONDS}s, nothing to go back to, so it was stopped"
    fi
    exit 1
  fi
  sleep 5
  waited=$((waited + 5))
done

echo "$NEW" > .last_good
# Keep only this image and the one before it (for a quick way back); the Droplet's disk is small.
docker image ls --format '{{.Repository}}:{{.Tag}}' "$IMAGE" \
  | grep -vxF -e "$IMAGE:$NEW" -e "$IMAGE:${OLD:-none}" \
  | xargs -r docker image rm >/dev/null 2>&1 || true
docker image prune -f
echo "deployed $NEW"
