// 启动一个仓库自带的本机设备进程（tools/device.mjs），返回 origin 与清理函数。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const deviceProgram = fileURLToPath(new URL('../tools/device.mjs', import.meta.url));

export async function startDevice(dataFile, label) {
  const child = spawn(process.execPath, [deviceProgram, dataFile], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(child, 'exit');
  const stdout = createInterface({ input: child.stdout });
  const firstLine = await Promise.race([
    once(stdout, 'line'),
    exited.then(() => {
      throw new Error(`设备进程 ${label} 未启动`);
    }),
  ]);
  const port = JSON.parse(firstLine[0]).port;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    label,
    async stop() {
      child.kill();
      await exited.catch(() => {});
    },
  };
}
