ARG NODE_IMAGE=node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
FROM ${NODE_IMAGE} AS build
RUN apt-get update --error-on=any && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /app/manager
# The backup engine is installed from the repository as a real copy (install-links in .npmrc), never a link:
# node_modules moves to /app/node_modules below, and a link would point at a folder that isn't in the image.
COPY packages/backup-core/package.json /app/packages/backup-core/package.json
COPY packages/backup-core/dist /app/packages/backup-core/dist
COPY manager/package*.json manager/.npmrc ./
RUN npm ci --ignore-scripts && test ! -L node_modules/@frameleaf/backup-core && test -f node_modules/@frameleaf/backup-core/dist/index.js
COPY manager/ ./
RUN cc -std=c11 -O2 -Wall -Wextra -Werror -D_FORTIFY_SOURCE=3 -fPIE -pie -Wl,-z,relro,-z,now -o /usr/local/bin/frameleaf-import-rename import-rename.c \
    && npm run build && npm prune --omit=dev --ignore-scripts

FROM ${NODE_IMAGE}
ARG TARGETARCH
RUN apt-get update --error-on=any && apt-get install -y --no-install-recommends docker-cli docker-compose restic openssl ca-certificates util-linux curl acl attr && test ! -e /etc/ssl/certs/emSign_ECC_Root_CA_-_G3.pem && test ! -e /etc/ssl/certs/Comodo_AAA_Services_root.pem && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /usr/local/lib/docker/cli-plugins \
    && ln -s /usr/bin/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose \
    && docker --version && docker compose version
RUN case "$TARGETARCH" in \
      amd64) checksum=4629c757b7618056f8ddd7e2625ae9fdd94c0372a65049520bc7d9df9efc7f71 ;; \
      arm64) checksum=c5d324e091826b0d7a78eb16fef316450b4eb9aaec045611c08ba06f5e73220a ;; \
      *) exit 1 ;; \
    esac \
    && curl --fail --location --proto '=https' --tlsv1.2 "https://github.com/sigstore/cosign/releases/download/v3.1.3/cosign-linux-${TARGETARCH}" -o /usr/local/bin/cosign \
    && printf '%s  %s\n' "$checksum" /usr/local/bin/cosign | sha256sum --check --strict \
    && chmod 755 /usr/local/bin/cosign
COPY --from=build /usr/local/bin/frameleaf-import-rename /usr/local/bin/frameleaf-import-rename
WORKDIR /app/manager
COPY --from=build /app/manager/node_modules /app/node_modules
COPY --from=build /app/manager/build ./build
COPY --from=build /app/manager/ui/dist ./ui/dist
COPY manager/package.json manager/release-worker.cjs manager/media-copy.cjs manager/entrypoint.sh ./
COPY .github/frameleaf-release.cjs .github/verify-release-bundle.cjs /app/.github/
COPY cosign.pub cosign-previous.pub /app/
ENV NODE_ENV=production
EXPOSE 9443
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "let u;try{u=new URL(process.env.MANAGER_ORIGIN||'https://127.0.0.1:9443')}catch{u=new URL('https://127.0.0.1:9443')}const m=u.protocol==='http:'?require('node:http'):require('node:https');const r=m.request({host:'127.0.0.1',port:9443,path:'/manager-api/status',headers:{Host:u.host},rejectUnauthorized:false,timeout:4000},res=>{res.resume();process.exit(res.statusCode>=200&&res.statusCode<300?0:1)});r.on('error',()=>process.exit(1));r.on('timeout',()=>{r.destroy();process.exit(1)});r.end()"]
ENTRYPOINT ["/bin/sh", "/app/manager/entrypoint.sh"]
