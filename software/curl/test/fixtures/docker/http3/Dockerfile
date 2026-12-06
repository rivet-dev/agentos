# Upstream nghttpx (QUIC/HTTP/3 frontend) and a native HTTP/3 curl used as the
# readiness reference for the curl HTTP/3 parity suite. Sources are pinned by
# SHA-256 in build.sh; the base image is pinned by digest and apt reads the
# Debian snapshot recorded in that image.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS build
RUN sed -i -e '/^URIs:/d' -e 's|^# http://snapshot|URIs: http://snapshot|' /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::Check-Valid-Until=false update \
 && apt-get install --yes --no-install-recommends ca-certificates curl g++ make perl pkg-config xz-utils \
 && rm -rf /var/lib/apt/lists/*
ARG JOBS=4
COPY build.sh /usr/local/src/build.sh
RUN PREFIX=/opt/http3 JOBS="$JOBS" bash /usr/local/src/build.sh

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
COPY --from=build /opt/http3/bin/nghttpx /opt/http3/bin/curl /usr/local/bin/
RUN nghttpx --version && curl --version | grep -w HTTP3
