# The alert notifier as its own small image (ADR 1242 D6 / P7), for packs whose
# platform runs a second process from an image: Fly (deploy/fly/fly.alerts.toml)
# and Render (deploy/render/render.alerts.yaml). Compose mounts the same script
# into a stock node image instead (deploy/compose/docker-compose.alerts.yml).
#
# Build context: the repo root.
#   docker build -f deploy/notifier/Dockerfile .
#
# What it runs: scripts/alert-notify.mjs every NOTIFY_INTERVAL_S seconds
# (default 900). It needs OPENWOP_ALERTS_URL, OPENWOP_ALERTS_TOKEN and
# OPENWOP_ALERT_WEBHOOK_URL, and a persistent /state, where it remembers which
# alerts it already posted. Without a persistent /state every restart re-posts
# what is firing and can never post a recovery it did not see start.
FROM node:22-alpine
WORKDIR /notify
COPY scripts/alert-notify.mjs /notify/alert-notify.mjs
ENV OPENWOP_ALERT_STATE_FILE=/state/alert-notify-state.json \
    OPENWOP_ALERT_SILENCES=/state/silences.json \
    NOTIFY_INTERVAL_S=900
CMD ["/bin/sh", "-c", "set -u; echo \"[alert-notify] every ${NOTIFY_INTERVAL_S}s\"; while true; do node /notify/alert-notify.mjs || echo \"[alert-notify] run exited $?\" >&2; sleep \"${NOTIFY_INTERVAL_S}\"; done"]
