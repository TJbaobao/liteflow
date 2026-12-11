import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 打包成可执行文件后源码不在磁盘上，所以配置和状态文件放在可执行文件旁边，页面用打包时嵌进去的那份；
// 用源码运行时它们都在 client 目录下。
// 这里不能写 createRequire(import.meta.url)：打包后 import.meta 是空的。node:sea 在 Node 20.12 之前没有
const sea = (() => {
  try { return process.getBuiltinModule('node:sea'); } catch { return null; }
})();

export const isPackaged = Boolean(sea?.isSea());

// 桌面外壳启动客户端时，用 LITEFLOW_CLIENT_DIR 告诉它外壳所在的目录。客户端程序本身是被外壳释放到用户目录下的，
// 但配置和状态文件要跟着外壳走，也就是使用者放 exe 的那个目录
const hostedDir = process.env.LITEFLOW_CLIENT_DIR ? path.resolve(process.env.LITEFLOW_CLIENT_DIR) : '';
export const isHosted = Boolean(hostedDir);

export const baseDir = hostedDir || (isPackaged ? path.dirname(process.execPath) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));

export function embeddedPage() {
  // 同步取出嵌入内容的函数，新版本的 Node 里叫 getRawAsset，20.12 和 21.x 里叫 getAssetAsBuffer；
  // 新版本返回的是 ArrayBuffer，这里统一成 Buffer
  const asset = sea.getRawAsset ? sea.getRawAsset('index.html') : sea.getAssetAsBuffer('index.html');
  return Buffer.from(asset);
}
