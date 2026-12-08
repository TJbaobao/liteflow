# LiteFlow 跨平台客户端

适用于 macOS、Windows 和 Linux 的 LiteFlow 智能体工作节点。

## 环境要求

- Node.js 18 或更高版本
- 可访问 LiteFlow 主服务

## 启动

```bash
cd client
cp .env.example .env
npm start
```

PowerShell 中可直接设置环境变量：

```powershell
$env:LITEFLOW_URL="http://127.0.0.1:3999"
$env:AGENT_NAME="Windows Agent"
pm start
```

macOS/Linux：

```bash
export LITEFLOW_URL=http://127.0.0.1:3999
export AGENT_NAME="Mac/Linux Agent"
npm start
```

## 另一台设备启动时的配置

不要使用 `127.0.0.1` 或 `localhost` 指向另一台设备上的 LiteFlow 主服务。应将主服务设备的局域网 IP 写入 `.env`：

```dotenv
LITEFLOW_URL=http://主服务IP地址:3999
CLIENT_HOST=0.0.0.0
CLIENT_PORT=4001
CLIENT_ADVERTISE_HOST=客户端设备IP地址
```

同时确认：

- 主服务设备可在局域网中访问
- 主服务监听 `0.0.0.0:3999`
- 主服务防火墙已开放 `3999` 入站端口
- 客户端防火墙已开放 `4001` 入站端口
- 两台设备可互相连通

## 功能

- 启动后自动注册或更新 LiteFlow 智能体
- 周期性心跳与任务同步
- 提供跨平台统一健康接口
- 随操作系统退出信号更新离线状态

## 接口

- `GET /`：客户端基本信息
- `GET /health`：健康状态
