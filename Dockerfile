FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
# Capped so a build cannot starve other apps on a shared server.
RUN NODE_OPTIONS=--max-old-space-size=1024 npm run build && npm prune --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/.next ./.next
COPY scripts ./scripts
COPY supabase ./supabase
RUN chown -R node:node .next
USER node
EXPOSE 3000
CMD ["node_modules/.bin/next", "start"]
