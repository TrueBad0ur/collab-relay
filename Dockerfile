FROM oven/bun:1
WORKDIR /app
COPY relay.ts ./
COPY dist ./dist
ENV PORT=7466 DIST_DIR=/app/dist
EXPOSE 7466
CMD ["bun","relay.ts"]
