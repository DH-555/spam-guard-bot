FROM node:26-bookworm-slim AS dependencies

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

WORKDIR /app

RUN npm install -g corepack && corepack enable

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile

FROM dependencies AS manifests

COPY src ./src
COPY scripts ./scripts
COPY visual-references ./visual-references
COPY ["easter-egg photos", "./easter-egg photos"]
RUN pnpm build:visual-references
RUN pnpm build:easter-egg-photos

FROM node:26-bookworm-slim AS runtime

ENV NODE_ENV="production"
WORKDIR /app

COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=manifests /app/generated ./generated
COPY package.json ./
COPY spam-messages.json ./spam-messages.json
COPY spam-users.json ./spam-users.json
COPY spam-description-patterns.json ./spam-description-patterns.json
COPY blocked-domains.json ./blocked-domains.json
COPY malicious-servers.json ./malicious-servers.json
COPY nsfw-server-keywords.json ./nsfw-server-keywords.json
COPY src ./src

RUN mkdir -p /app/data /home/node/.cache/ppu-paddle-ocr \
  && chown -R node:node /app \
  && chown -R node:node /home/node/.cache

USER node

CMD ["node", "src/index.js"]
