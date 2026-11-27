# 单容器部署：Node 22 自带 node:sqlite，不需要额外的数据库服务
FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production \
    PORT=3210 \
    TZ=Asia/Shanghai \
    MONITOR_DATA_DIR=/app/data/monitor

COPY package.json package-lock.json ./
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm config set registry "$NPM_REGISTRY" \
 && npm ci --omit=dev --no-audit --no-fund

COPY . .
RUN mkdir -p /app/data/monitor /app/logs

EXPOSE 3210

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3210/api/health > /dev/null || exit 1

CMD ["node", "server.js"]
