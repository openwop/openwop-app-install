# ADR 1234 P2: the cost sentinel as a Cloud Run job. Read-only; no dependencies.
FROM node:22-slim
WORKDIR /app
COPY checks.mjs collect.mjs index.mjs ./
USER node
ENTRYPOINT ["node", "index.mjs", "--bus"]
