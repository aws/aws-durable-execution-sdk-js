FROM public.ecr.aws/docker/library/node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
WORKDIR /app
COPY app.mjs .
EXPOSE 8080
# Lambda snapshots the running process after it starts.
CMD ["node", "app.mjs"]
