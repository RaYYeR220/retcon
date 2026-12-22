FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends tzdata && rm -rf /var/lib/apt/lists/*
ENV TZ=Europe/Warsaw
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY web ./web
COPY fixtures ./fixtures
COPY scenarios ./scenarios
ENV PORT=8080
CMD ["node", "src/cli.ts", "demo", "--port", "8080"]
