FROM golang:1.25-alpine AS build
WORKDIR /src
COPY goclient.go .
RUN CGO_ENABLED=0 go build -o /goclient goclient.go
FROM busybox:1.37
COPY --from=build /goclient /goclient
CMD ["cp", "/goclient", "/out/goclient"]
