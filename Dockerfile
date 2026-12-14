FROM oven/bun:1-debian

RUN apt-get update && apt-get install -y --no-install-recommends \
    openssh-client \
    sshpass \
    git \
    curl \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json tsconfig.json ./
COPY src ./src
COPY prompts ./prompts
COPY web ./web

ENV NODE_ENV=production
EXPOSE 10000

CMD ["bun", "run", "src/cli.ts", "hub"]
