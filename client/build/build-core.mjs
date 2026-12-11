// 生成桌面外壳里内置的客户端：先用 esbuild 把源码并成一个文件，再用 Node 自带的单文件应用（SEA）
// 把它和页面一起嵌进 node.exe 的副本，最后压缩成一个数据文件（build/out/core.pack），外壳编译时把它嵌进去。
// 生成的 exe 也能单独运行（带命令行窗口），主要用来调试。在 client 目录下运行 npm run build:core
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const { inject } = createRequire(import.meta.url)('postject/dist/api.js');

const buildDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(buildDir, '..');
const outDir = path.join(buildDir, 'out');
const coreName = `liteflow-client-core${process.platform === 'win32' ? '.exe' : ''}`;
// Node 在可执行文件里找嵌入内容时靠这个标记
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function fail(message) {
  console.error(`打包失败：${message}`);
  process.exit(1);
}

// 去掉 exe 的数字签名。签名用的证书表挂在文件末尾、不在程序内容里，把它从文件头的目录里删掉再截掉即可；
// 带着签名的文件不能改写，嵌入内容前必须先去掉（去掉后无法再验证来源，见 README 的说明）
function stripSignature(buffer) {
  const peOffset = buffer.readUInt32LE(0x3c);
  if (buffer.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0') throw new Error('node.exe 不是预期的 PE 格式');
  const optionalHeader = peOffset + 4 + 20;
  const magic = buffer.readUInt16LE(optionalHeader);
  // 数据目录在可选文件头的最后：PE32 在第 96 字节，PE32+ 在第 112 字节；证书表是其中第 5 项（下标 4）
  const certificateEntry = optionalHeader + (magic === 0x20b ? 112 : 96) + 4 * 8;
  const address = buffer.readUInt32LE(certificateEntry);
  const size = buffer.readUInt32LE(certificateEntry + 4);
  if (!address || !size) return buffer;
  buffer.fill(0, certificateEntry, certificateEntry + 8);
  return buffer.subarray(0, address);
}

if (process.platform !== 'win32') fail('目前只做了 Windows 版本');
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) fail(`需要 Node 22 或更高版本，现在是 ${process.version}`);

// 输出目录偶尔会被杀毒软件或索引服务短暂锁住（刚写过 90 多 MB 的文件）：清不掉时继续构建，
// 里面的文件马上会被覆盖，只有真的写不进去时才会失败
try {
  fs.rmSync(outDir, { recursive: true, force: true });
} catch (error) {
  console.warn(`输出目录 ${outDir} 清理失败（${error instanceof Error ? error.message : String(error)}），继续构建`);
}
fs.mkdirSync(outDir, { recursive: true });

// 1. 源码并成一个文件。打包机器（通常就是主服务）的局域网 IP 会作为一个常量写进程序里：
//    桌面版在别的机器上装包后不用改地址就能连上主服务；用源码运行时没有这个值，退回 127.0.0.1
const buildLiteflowHost = process.env.BUILD_LITEFLOW_HOST || '';
if (buildLiteflowHost) console.log(`默认主服务地址写为 http://${buildLiteflowHost}:3999`);
await build({
  absWorkingDir: root,
  entryPoints: ['src/index.js'],
  outfile: path.join(outDir, 'client.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: `node${major}`,
  // 这个格式里 import.meta 本来就是空的（源码里它只用来找源码方式运行时的目录，打包后走不到），写明省得 esbuild 每次警告
  define: { 'import.meta.url': 'undefined', __BUILD_LITEFLOW_HOST__: JSON.stringify(buildLiteflowHost) },
  legalComments: 'none',
  logLevel: 'warning'
});
console.log('源码已合并');

// 2. 生成要嵌进去的内容：脚本和页面。配置文件里的路径是相对当前目录的，所以在 build 目录下运行
execFileSync(process.execPath, ['--experimental-sea-config', 'sea-config.json'], { cwd: buildDir, stdio: ['ignore', 'ignore', 'inherit'] });
console.log('嵌入内容已生成');

// 3. node.exe 的副本，去掉签名后嵌入
const core = path.join(outDir, coreName);
fs.writeFileSync(core, stripSignature(fs.readFileSync(process.execPath)));
await inject(core, 'NODE_SEA_BLOB', fs.readFileSync(path.join(outDir, 'client.blob')), { sentinelFuse: FUSE });
console.log(`客户端已生成：${coreName}`);

// 4. 压缩。文件开头 8 个字节是解压后的大小，后面是原始的 deflate 数据；外壳靠它释放客户端
const bytes = fs.readFileSync(core);
const size = Buffer.alloc(8);
size.writeBigUInt64LE(BigInt(bytes.length));
const packed = Buffer.concat([size, zlib.deflateRawSync(bytes, { level: 9 })]);
fs.writeFileSync(path.join(outDir, 'core.pack'), packed);
console.log(`压缩后 ${(packed.length / 1024 / 1024).toFixed(1)} MB（原来 ${(bytes.length / 1024 / 1024).toFixed(1)} MB，内含 Node ${process.version}）`);
