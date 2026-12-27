FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

WORKDIR /opt/atlas
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787
# Private checkouts may have owner-only permissions. Keep the runtime readable by node.
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=optional --ignore-scripts --no-audit --no-fund \
    && mkdir -p /var/lib/atlas/uploads \
    && chown node:node /var/lib/atlas/uploads \
    && chmod 0700 /var/lib/atlas/uploads
ENV TMPDIR=/var/lib/atlas/uploads
COPY --chown=node:node server.mjs LICENSE LICENSE-Lucide.txt ./
COPY --chown=node:node src/*.mjs ./src/
COPY --chown=node:node public/ ./public/
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
