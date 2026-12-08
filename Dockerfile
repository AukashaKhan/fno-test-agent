# Hosted version: Node + a Chromium browser the server controls.
FROM mcr.microsoft.com/playwright:v1.49.0-jammy
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
ENV HOSTED=1 NO_SANDBOX=1 NODE_ENV=production
USER pwuser
CMD ["node", "server.js"]
