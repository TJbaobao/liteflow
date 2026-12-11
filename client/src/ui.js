import fs from 'node:fs';
import { spawn } from 'node:child_process';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ANY_ADDRESSES = new Set(['', '::', '0.0.0.0']);
const HOST_NAME = /^[A-Za-z0-9.\-:\[\]]+$/;

// 监听地址对应的主机名写法：监听所有网卡时没有具体的主机名；IPv6 地址要加方括号
function hostNameOf(host) {
  if (ANY_ADDRESSES.has(host)) return '';
  return (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host).toLowerCase();
}

// 请求是不是从本机发出的：页面和任务内容只给本机看，局域网里只能访问健康接口。
// 除了看来源地址，还要看主机名：浏览器把别的域名解析到本机时，来源也是本机地址，但那样的页面不该拿到数据。
// 只监听某个网卡地址时，本机访问它的来源地址不是回环地址，但和目标地址相同，也算本机
export function isLocalUiRequest(req, listeningHost = '') {
  const plain = value => String(value || '').replace(/^::ffff:/i, '');
  const address = plain(req.socket.remoteAddress);
  const fromThisMachine = address === '::1' || address.startsWith('127.') || (Boolean(hostNameOf(listeningHost)) && address === plain(req.socket.localAddress));
  if (!fromThisMachine) return false;
  try {
    const name = new URL(`http://${req.headers.host || ''}`).hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(name) || name === hostNameOf(listeningHost);
  } catch {
    return false;
  }
}

// 本机页面的地址。监听所有网卡时用回环地址；主机名里有其他字符时拼不进命令行，返回空字符串
export function localPageUrl(host, port) {
  const name = hostNameOf(host) || '127.0.0.1';
  if (!HOST_NAME.test(name)) return '';
  return `http://${name}:${port}/ui`;
}

// 在默认浏览器里打开页面。launch 只在测试时替换
export function openBrowser(url, launch = spawn) {
  // Windows 上用 cmd 的 start：第一个引号里的空字符串是窗口标题，否则地址会被当成标题
  const [command, args, options] = process.platform === 'win32'
    ? [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"start "" "${url}""`], { windowsVerbatimArguments: true }]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {}];
  try {
    const child = launch(command, args, { detached: true, stdio: 'ignore', windowsHide: true, ...options });
    child.on('error', error => console.warn(`[LiteFlow Client] 没能打开浏览器，请手动访问 ${url}：${error instanceof Error ? error.message : String(error)}`));
    child.unref();
  } catch (error) {
    console.warn(`[LiteFlow Client] 没能打开浏览器，请手动访问 ${url}：${error instanceof Error ? error.message : String(error)}`);
  }
}

// 这台机器最近执行过的任务。需求进入下一阶段后会在主服务上改派给别的智能体，这里留一份这台机器自己的执行记录
export function createRunHistory(file, limit = 20) {
  let runs = [];
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(saved)) runs = saved.filter(run => run && typeof run === 'object' && typeof run.id === 'string');
  } catch { /* 还没有记录，或者文件损坏：从空白开始 */ }
  return {
    list: () => runs,
    record(run) {
      runs = [run, ...runs.filter(item => item.id !== run.id)].slice(0, limit);
      try {
        fs.writeFileSync(file, JSON.stringify(runs));
      } catch (error) {
        console.warn(`[LiteFlow Client] 执行记录没有写入 ${file}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
}
