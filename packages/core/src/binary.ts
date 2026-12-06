export {
	currentSidecarPlatform,
	DEFAULT_SIDECAR_DOWNLOAD_TIMEOUT_MS,
	DEFAULT_SIDECAR_DOWNLOAD_URL,
	resolvePublishedSidecarBinary,
	resolveSidecarBinary,
	SIDECAR_BIN_ENV,
	SIDECAR_DOWNLOAD_TIMEOUT_ENV,
	SIDECAR_DOWNLOAD_URL_ENV,
	SidecarBinaryError,
	type SidecarBinaryErrorCode,
	sidecarCacheRoot,
	sidecarDownloadUrl,
} from "./sidecar/binary.js";
