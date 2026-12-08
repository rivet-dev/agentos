# Native Git for the git and ssh parity suites: the git-over-ssh and smart-HTTP server backends, repository setup, and native comparison runs.
# Base image is pinned by digest and apt reads the Debian snapshot recorded in
# that image, so package versions cannot drift between builds.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN sed -i -e '/^URIs:/d' -e 's|^# http://snapshot|URIs: http://snapshot|' /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::Check-Valid-Until=false update \
 && apt-get install --yes --no-install-recommends ca-certificates 'git=1:2.47.3-0+deb13u1' \
 && rm -rf /var/lib/apt/lists/*
