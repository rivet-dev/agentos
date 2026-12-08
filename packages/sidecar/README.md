# @rivet-dev/agentos-sidecar

Offline bundle of the native agentOS sidecar binary.

`@rivet-dev/agentos` does not depend on this package. On first use it
downloads the sidecar for its exact version from
`https://releases.rivet.dev/agent-os/<version>/sidecar/`, verifies it against
SHA-256 checksums embedded in the package, and caches it under
`$XDG_CACHE_HOME/agentos` (default `~/.cache/agentos`).

Install this package at the same version as `@rivet-dev/agentos` when the host
cannot reach that download, for example in an air-gapped or offline install. It
declares the `@rivet-dev/agentos-sidecar-<platform>` packages as optional
dependencies, so npm installs only the binary for the current
`os`/`cpu`/`libc`, and `@rivet-dev/agentos` uses it without a download:

```bash
npm install @rivet-dev/agentos@<version> @rivet-dev/agentos-sidecar@<version>
```

```js
const { getSidecarPath } = require("@rivet-dev/agentos-sidecar");

const binaryPath = getSidecarPath();
```

Set `AGENTOS_SIDECAR_BIN` to an absolute path to override resolution (useful
for development or custom builds).

Supported platforms: `linux-x64-gnu`, `linux-arm64-gnu`, `darwin-arm64`, `darwin-x64`.
