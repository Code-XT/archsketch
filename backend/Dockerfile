# syntax=docker/dockerfile:1
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/archsketch-api ./cmd/api

FROM alpine:3
RUN adduser -D -H -u 10001 app && mkdir -p /data && chown app /data
COPY --from=build /out/archsketch-api /usr/local/bin/archsketch-api
USER app
ENV PORT=8080 DATABASE_PATH=/data/archsketch.db
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["archsketch-api"]
