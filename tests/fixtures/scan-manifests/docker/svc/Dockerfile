FROM node:20 AS build
WORKDIR /app
RUN npm ci

FROM build AS test
RUN npm test

FROM node:20-slim
EXPOSE 3000
EXPOSE 9229
CMD ["node", "server.js"]
