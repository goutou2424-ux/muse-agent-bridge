FROM node:22-alpine

WORKDIR /app

# Copy zero-dependency application files
COPY package.json ./
COPY src ./src
COPY scripts ./scripts
COPY examples ./examples
COPY .env.example ./

RUN mkdir -p /app/data \
    && chmod +x /app/src/bridge.js /app/src/distill.js /app/src/ledger-cli.js /app/scripts/notify.sh \
    && chown -R node:node /app

USER node

ENV NODE_ENV=production \
    BRIDGE_HOST=0.0.0.0 \
    BRIDGE_PORT=8787 \
    DATA_DIR=/app/data

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.BRIDGE_PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/bridge.js"]
