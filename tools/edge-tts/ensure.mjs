// 确保本地 edge-tts 语音服务（OpenAI 兼容，127.0.0.1:5050）已启动。
// 由 package.json 的 dev / start 脚本在启动 OpenMAIC 前调用；失败时只警告，不阻断主服务。
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.OPENMAIC_TTS_PORT || 5050);
const health = `http://127.0.0.1:${PORT}/health`;

async function isUp() {
  try {
    const res = await fetch(health, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

if (await isUp()) process.exit(0);

const python = join(here, '.venv', 'Scripts', 'python.exe');
const pythonPosix = join(here, '.venv', 'bin', 'python');
const bin = existsSync(python) ? python : existsSync(pythonPosix) ? pythonPosix : null;
if (!bin || !existsSync(join(here, 'server.py'))) {
  console.warn('[edge-tts] 未找到本地语音服务环境，跳过自动启动（语音将不可用）');
  process.exit(0);
}

const child = spawn(bin, ['-u', join(here, 'server.py'), '--port', String(PORT)], {
  cwd: here,
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
  env: { ...process.env, PYTHONUTF8: '1' },
});
child.unref();

for (let i = 0; i < 20; i++) {
  await new Promise((r) => setTimeout(r, 500));
  if (await isUp()) {
    console.log(`[edge-tts] 本地语音服务已启动：http://127.0.0.1:${PORT}`);
    process.exit(0);
  }
}
console.warn('[edge-tts] 本地语音服务启动超时，OpenMAIC 仍会启动，但语音可能不可用');
process.exit(0);
