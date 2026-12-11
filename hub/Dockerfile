FROM oven/bun:1

WORKDIR /app
COPY hub.ts guards.ts page.html ./

ENV NODE_ENV=production
ENV HOME=/tmp
USER 1000:1000
EXPOSE 7467
CMD ["bun", "hub.ts"]
