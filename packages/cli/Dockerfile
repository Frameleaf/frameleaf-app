FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
  CI=1

WORKDIR /usr/src/app
COPY package* pnpm* .pnpmfile.cjs ./
COPY ./packages ./packages/

RUN npm install --global --ignore-scripts corepack@0.37.0 && \
  corepack enable pnpm && \
  pnpm --filter @frameleaf/sdk --filter @frameleaf/cli install --frozen-lockfile && \
  pnpm --filter @frameleaf/sdk --filter @frameleaf/cli build && \
  pnpm --filter @frameleaf/cli --prod --no-optional deploy /output/cli-pruned

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS core

RUN apt-get update --error-on=any && \
  apt-get install -y --no-install-recommends ca-certificates && \
  test ! -e /etc/ssl/certs/emSign_ECC_Root_CA_-_G3.pem && \
  test ! -e /etc/ssl/certs/Comodo_AAA_Services_root.pem && \
  rm -rf /var/lib/apt/lists/* && \
  mkdir -p /import && \
  chown node:node /import

WORKDIR /usr/src/app
COPY --from=build /output/cli-pruned ./

WORKDIR /import
USER node

ENTRYPOINT ["node", "/usr/src/app/dist/index.js"]
