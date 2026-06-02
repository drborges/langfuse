FROM node:24-alpine

WORKDIR /runner
COPY runner.mjs /runner/runner.mjs

USER node
ENTRYPOINT ["node", "/runner/runner.mjs"]
