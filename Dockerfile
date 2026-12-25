# The keeper only. The site itself runs on Vercel.
FROM node:22-slim
ENV NODE_ENV=production KEEPER_DATA=/data/orders.json
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server ./server
COPY keeper ./keeper
CMD ["node", "keeper/index.js"]
