FROM node:24.22.1-bookworm AS builder

ARG NODE_ENV=production

WORKDIR /misskey

COPY . ./

RUN apt-get update \
	&& apt-get install -y --no-install-recommends build-essential \
	&& rm -rf /var/lib/apt/lists/*
RUN git submodule update --init
RUN CYPRESS_INSTALL_BINARY=0 NODE_ENV=development yarn install --frozen-lockfile --non-interactive
RUN yarn build
RUN yarn install --production --frozen-lockfile --non-interactive --ignore-scripts \
	&& yarn --cwd packages/backend install --production --frozen-lockfile --non-interactive
RUN rm -rf .git

FROM node:24.22.1-bookworm-slim AS runner

WORKDIR /misskey

RUN apt-get update \
	&& apt-get install -y --no-install-recommends ca-certificates ffmpeg tini \
	&& rm -rf /var/lib/apt/lists/*

COPY . ./
RUN rm -rf .git
COPY --from=builder /misskey/node_modules ./node_modules
COPY --from=builder /misskey/built ./built
COPY --from=builder /misskey/packages/backend/node_modules ./packages/backend/node_modules
COPY --from=builder /misskey/packages/backend/built ./packages/backend/built

ENV NODE_ENV=production
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["npm", "run", "migrateandstart"]
