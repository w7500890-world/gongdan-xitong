FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json vite.config.ts ./
COPY web/ web/
COPY admin/ admin/
COPY shared/ shared/
COPY server/ server/
COPY tests/ tests/
ARG VERIFY_UPDATE=0
ARG TICKETS_REVISION
RUN --network=none npm run build
RUN if [ "$VERIFY_UPDATE" = 1 ]; then npm audit --audit-level=high; fi
RUN --network=none if [ "$VERIFY_UPDATE" = 1 ]; then npm test; fi

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 DATA_DIR=/data
ARG TICKETS_REVISION
ENV TICKETS_REVISION=$TICKETS_REVISION
RUN mkdir -p /data && chown node:node /data
COPY --from=build /app/package.json ./
COPY --from=dependencies /app/node_modules/ node_modules/
COPY --from=build /app/dist/ dist/
COPY --from=build /app/server/ server/
COPY --from=build /app/shared/ shared/
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
ENTRYPOINT ["node", "server/main.ts"]

# Only the local preview includes the simulated customer and sample tickets.
FROM runtime AS preview-client
COPY --from=build /app/node_modules/@electric-sql/pglite/ node_modules/@electric-sql/pglite/
COPY tests/database.ts tests/database.ts
COPY scripts/preview-client.ts scripts/preview-client.ts
ENTRYPOINT ["node", "scripts/preview-client.ts"]

FROM runtime AS production
