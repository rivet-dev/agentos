# Real OpenSSH server for the curl SFTP/SCP parity suite.
# Base image is pinned by digest and apt reads the Debian snapshot recorded in
# that image, so package versions cannot drift between builds.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN sed -i -e '/^URIs:/d' -e 's|^# http://snapshot|URIs: http://snapshot|' /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::Check-Valid-Until=false update \
 && apt-get install --yes --no-install-recommends 'openssh-server=1:10.0p1-7+deb13u4' \
 && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
 && install -d -m 0755 /run/sshd
COPY sshd_config /etc/ssh/fixture_sshd_config
COPY --chmod=0755 fixture-sshd /usr/local/bin/fixture-sshd
EXPOSE 22
CMD ["fixture-sshd"]
