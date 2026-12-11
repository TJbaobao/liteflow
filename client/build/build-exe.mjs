// 把客户端做成一个带窗口的桌面程序：先生成并压缩内置的客户端（build-core.mjs），再编译桌面外壳（desktop/）。
// 外壳把压缩后的客户端嵌在自己的程序文件里，运行时释放到用户目录下启动，并在窗口里显示它的页面。
// 目前只做了 Windows。在 client 目录下运行 npm run build:exe，产物在 dist/ 下
import fs from 'node:fs';
import os from 'node:os';
import dgram from 'node:dgram';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const buildDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(buildDir, '..');
const desktopDir = path.join(root, 'desktop');
const distDir = path.join(root, 'dist');
const exeName = `liteflow-client-${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`;

function fail(message) {
  console.error(`打包失败：${message}`);
  process.exit(1);
}

// 打包机器（通常就是主服务所在机器）的局域网 IP：作为默认主服务地址写进程序和 dist 的 .env.example。
// 用“连一个公网地址再读本机出口”的办法拿默认路由的网卡；失败时退回网卡列表里的第一个 IPv4，再不行就留空
async function detectLanIp() {
  const fromRoute = await new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    const done = value => {
      try { socket.close(); } catch { /* 还没连上 */ }
      resolve(value);
    };
    socket.once('error', () => done(''));
    socket.connect(80, '8.8.8.8', () => done(socket.address().address));
    setTimeout(() => done(''), 2000).unref();
  });
  if (fromRoute) return fromRoute;
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const address of interfaces || []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return '';
}

if (process.platform !== 'win32') fail('目前只做了 Windows 版本');

const lanIp = await detectLanIp();
if (lanIp) console.log(`打包机器的局域网 IP：${lanIp}（将作为客户端的默认主服务地址）`);
else console.warn('没能探测到局域网 IP，客户端的默认主服务地址保持 127.0.0.1');

execFileSync(process.execPath, [path.join(buildDir, 'build-core.mjs')], { stdio: 'inherit', env: { ...process.env, BUILD_LITEFLOW_HOST: lanIp } });
console.log('开始编译桌面外壳');

const cargo = process.env.CARGO || 'cargo';
try {
  execFileSync(cargo, ['build', '--release'], { cwd: desktopDir, stdio: 'inherit' });
} catch (error) {
  if (error.code === 'ENOENT') fail('找不到 cargo。编译桌面外壳需要安装 Rust：https://www.rust-lang.org/tools/install');
  fail(`桌面外壳没有编译通过（退出码 ${error.status ?? '?'}）`);
}

const built = path.join(desktopDir, 'target', 'release', 'liteflow-client.exe');
fs.mkdirSync(distDir, { recursive: true });
try {
  fs.copyFileSync(built, path.join(distDir, exeName));
} catch (error) {
  fail(`写不进 dist\\${exeName}，它可能正在运行，先关掉它再试（${error.message}）`);
}
// dist 里的 .env.example：把默认主服务地址写成打包机器的局域网 IP（exe 内置的默认值和它一致）。
// 没探测到 IP 时原样复制，保持模板里的占位写法
const envExampleSource = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
fs.writeFileSync(
  path.join(distDir, '.env.example'),
  lanIp
    ? envExampleSource
        .replace(
          /LITEFLOW_URL=http:\/\/主服务IP地址:3999/,
          `LITEFLOW_URL=http://${lanIp}:3999`
        )
        .replace(
          '# 在另一台设备上填写 LiteFlow 主服务所在设备的局域网 IP 或域名',
          `# 下面是打包机器（主服务所在机器）的局域网 IP；主服务换机器时改成它的 IP`
        )
    : envExampleSource
);
const size = Math.round(fs.statSync(path.join(distDir, exeName)).size / 1024 / 1024);
console.log(`完成：client/dist/${exeName}（${size} MB）`);
console.log('把它和 .env.example 一起发给别人：照 .env.example 填好 API_TOKEN（必要）和可选配置，另存为同目录下的 .env，再双击运行。');
