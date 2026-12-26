LDFLAGS = -s -w
.PHONY: test build
test:
	go vet ./...
	go test -race ./...
build:
	mkdir -p dist
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -buildvcs=false -trimpath -ldflags "$(LDFLAGS)" -o dist/monolithos-linux-amd64 .
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -buildvcs=false -trimpath -ldflags "$(LDFLAGS)" -o dist/monolithos-linux-arm64 .
	CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 go build -buildvcs=false -trimpath -ldflags "$(LDFLAGS)" -o dist/monolithos-linux-armv7 .
	cd dist && sha256sum monolithos-linux-* > SHA256SUMS
