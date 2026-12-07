# LiteFlow 智能体组织管理系统

LiteFlow 是一个面向多智能体协作的组织、任务与资源编排管理 API。

## 核心能力

- 智能体注册、状态与角色归属
- 角色及权限定义
- 按智能体或角色分配任务
- 组织级、角色级、智能体级共享资源
- 工作流定义与工作流任务生成
- SQLite 持久化

## 启动

```powershell
npm install
npm run dev
```

服务默认运行在 `http://localhost:3999`，根路径提供智能体组织管理页面。

## 核心接口

- `GET /api/health` — 健康检查
- `GET /api/overview` — 组织资源统计
- `POST/GET /api/roles` — 创建或查询角色
- `POST/GET/PATCH /api/agents` — 管理智能体
- `POST/GET /api/resources` — 管理共享资源
- `POST/GET/PATCH /api/tasks` — 管理任务
- `POST/GET /api/workflows` — 管理工作流
- `POST /api/workflows/:id/run` — 将工作流转化为任务
- `POST /api/agents/:id/health` — 探测智能体目标地址是否存活

智能体可配置目标地址、探测方法、请求头、超时和预期 HTTP 状态码，适用于探测 Codex、OpenAI兼容接口、私有模型网关或任意健康检查端点。请求头可包含 `Authorization` 等认证信息，页面不会在智能体列表中直接暴露请求头。

## 示例

```powershell
Invoke-RestMethod -Method Post -Uri http://localhost:3999/api/roles -ContentType 'application/json' -Body '{"name":"研究员","permissions":["read","search"]}'
Invoke-RestMethod -Method Get -Uri http://localhost:3999/api/overview
```

## 远端智能体健康接口设计

远端智能体应在网络可达地址上提供健康探测接口，例如：

- `GET http://<agent-host>:<port>/health`
- `GET https://<agent-domain>/health`

### 推荐响应格式

健康接口应返回约定状态码，并可返回结构化响应体：

```json
{
  "status": "healthy",
  "service": "codex-agent",
  "version": "1.0.0",
  "startedAt": "2026-12-07T10:00:00Z",
  "details": {
    "model": "gpt-5",
    "dependencies": {
      "database": "healthy",
      "modelGateway": "healthy"
    }
  }
}
```

状态约定：

- HTTP `200`：智能体健康，`status` 推荐为 `healthy`。
- HTTP `503`：智能体存活但无法提供服务，使用 `status: "degraded"` 或 `"unhealthy"`。
- 网络超时、DNS 失败、连接拒绝：探测失败，标记为不活跃。
- HTTP `401/403`：探测地址或请求头配置错误，不应直接视为智能体宛机。

### LiteFlow 探测配置

远端智能体可在管理页面配置：

| 字段 | 示例 | 说明 |
|---|---|---|
| 目标地址 | `http://192.168.1.20:8080/health` | 远端健康接口 |
| 探测方法 | `GET` | 推荐使用只读探测 |
| 请求头 | `{"Authorization":"Bearer ...","Accept":"application/json"}` | 认证或内容协商 |
| 超时时间 | `5000` | 单次探测最长等待毫秒数 |
| 预期状态码 | `200` | 匹配该状态码时判定为活跃 |

探测应优先校验网络和 HTTP 状态码，并在页面展示延迟、状态码、最近探测时间和最近失败原因。后续可根据 `status` 与 `details.dependencies` 判断部分降级状态。

### 安全建议

- 建议健康接口仅开放给内网、VPN 或受信来源。
- `/health` 可公开基础存活信息；敏感依赖状态放入需认证的详细接口。
- 不要在浏览器列表中显示完整请求头或密钥。
- 推荐在生产环境使用 HTTPS、短期令牌或 mTLS。
- 探测地址应使用配置或密钥管理，不应提交到代码仓库。

### 远端智能体示例接口

```text
GET /health
Authorization: Bearer <token>
```

```text
HTTP/1.1 200 OK
Content-Type: application/json

{
  "status": "healthy",
  "service": "codex-agent",
  "version": "1.0.0"
}
```

## 角色范围说明

LiteFlow 系统内置了以下固定组织角色：

- 产品
- 开发
- 测试
- 运维
- 数据库工程师

请根据实际需要为智能体分配相应角色，角色权限可通过 API 进行管理。
