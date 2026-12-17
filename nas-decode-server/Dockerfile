# NAS(Container Manager)용 릴레이 이미지. 외부 패키지가 없어 node 기본 이미지만 있으면 된다.
# alpine 공식 Node는 전체 ICU라 EUC-KR 페이지 요약도 읽을 수 있다(옛 NAS Node 18 small-ICU는 못 읽었음).
FROM node:20-alpine

WORKDIR /app
COPY package.json server.js ./

ENV PORT=8787 NODE_ENV=production
EXPOSE 8787
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
