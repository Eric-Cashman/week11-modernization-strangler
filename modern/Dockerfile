FROM node:22-alpine
WORKDIR /app
COPY server.js .
RUN mkdir -p /data
EXPOSE 3100
CMD ["node", "server.js"]
