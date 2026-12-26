# Debian rather than Alpine: Node's official builds are made for Debian's C library, not Alpine's.
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS dependencies
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# The pnpm version comes from package.json, so it is written down only once.
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" \
  && pnpm install --prod --frozen-lockfile

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
ENV NODE_ENV=production
WORKDIR /app
# For product images. A named volume mounted here takes over this owner, so the server can write
# to it. UPLOAD_DIR isn't set, because without a volume the images would go with the container.
RUN install --directory --owner=node --group=node /uploads
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY migrations ./migrations
COPY src ./src
USER node
EXPOSE 3000
# Node runs directly, so it is the one told to stop, and finishes open requests first.
CMD ["node", "src/main.ts"]
