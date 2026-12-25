FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    DATA_DIR=/app/data

WORKDIR /app

COPY package.json ./
COPY server ./server
COPY public ./public
COPY examples ./examples

RUN mkdir -p /app/data && chown -R node:node /app

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "server/start.js"]
CMD ["--mode=all"]

