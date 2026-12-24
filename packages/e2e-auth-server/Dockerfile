ARG NODE_IMAGE=node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
FROM ${NODE_IMAGE}

RUN apt-get update --error-on=any && \
  apt-get install -y --no-install-recommends ca-certificates && \
  test ! -e /etc/ssl/certs/emSign_ECC_Root_CA_-_G3.pem && \
  test ! -e /etc/ssl/certs/Comodo_AAA_Services_root.pem && \
  rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src/app

RUN npm install --global --ignore-scripts corepack@0.37.0 && corepack enable pnpm

COPY package* pnpm* .pnpmfile.cjs ./
COPY ./packages/patches ./packages/patches/
COPY ./packages/e2e-auth-server/package.json ./packages/e2e-auth-server/

WORKDIR /usr/src/app/packages/e2e-auth-server
RUN pnpm install --frozen-lockfile

COPY ./packages/e2e-auth-server ./

EXPOSE 2286
CMD ["pnpm", "run", "start"]
