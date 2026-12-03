# MDTP production image (multi-stage)
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S mdtp && adduser -S mdtp -G mdtp
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma7.config.ts ./prisma7.config.ts
COPY --from=builder /app/src/generated/prisma ./src/generated/prisma
COPY --from=builder ["/app/src/app/(app)/tasks/document.html", "./src/app/(app)/tasks/document.html"]
COPY --from=builder /app/next.config.mjs ./next.config.mjs
COPY --from=builder /app/scripts/run-telegram-reminders.mjs ./scripts/run-telegram-reminders.mjs
RUN mkdir -p /app/uploads && chown -R mdtp:mdtp /app/uploads
USER mdtp
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["npx", "next", "start", "-p", "3000"]
