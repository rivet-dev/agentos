import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { createSocket } from 'node:dgram';
import { createKernel, createInMemoryFileSystem, createWasmVmRuntime, C_BUILD_DIR, COMMANDS_DIR, allowAll } from '@rivet-dev/agentos-test-harness';
export const nativeExec = promisify(execFile);
export const payload = Buffer.from(Array.from({ length: 128 * 1024 }, (_, i) => i % 251));
export const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export async function unusedUdpPort(): Promise<number> {
  const socket = createSocket('udp4');
  socket.bind(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port; socket.close(); await once(socket, 'close'); return port;
}
export async function withVm(ports: number[], files: Record<string, Uint8Array>, deny: boolean, run: (kernel: ReturnType<typeof createKernel>) => Promise<void>) {
  const filesystem = createInMemoryFileSystem();
  const kernel = createKernel({filesystem, permissions: deny ? {network: 'deny'} : allowAll, loopbackExemptPorts: deny ? [] : ports});
  try {
    await kernel.mount(createWasmVmRuntime({commandDirs: [C_BUILD_DIR, COMMANDS_DIR]}));
    await filesystem.mkdir('/tmp', {recursive: true});
    for (const [name, data] of Object.entries(files)) await kernel.writeFile(`/tmp/${name}`, data);
    await run(kernel);
  } finally { await kernel.dispose(); }
}
