# Native Vim, driven over a real PTY by tests/helpers/native-vim-ref.py, for the Vim parity suite.
# Base image is pinned by digest and apt reads the Debian snapshot recorded in
# that image, so package versions cannot drift between builds.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN sed -i -e '/^URIs:/d' -e 's|^# http://snapshot|URIs: http://snapshot|' /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::Check-Valid-Until=false update \
 && apt-get install --yes --no-install-recommends 'python3=3.13.5-1' 'vim=2:9.1.1230-2+deb13u2' \
 && rm -rf /var/lib/apt/lists/*
