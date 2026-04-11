FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --production
COPY dist/ ./dist/
COPY src/db/schema.sql ./dist/src/db/schema.sql
EXPOSE 7391
ENTRYPOINT ["node", "dist/src/bin/devsync.js"]
CMD ["start"]
