# LiteFlow 智能体组织管理系统

LiteFlow 是一个面向多智能体协作的组织、任务与资源编排管理 API。

## 核心能力

- 智能体注册、状态与角色归属
- 客户端检查本机的智能体并主动上报（版本、运行状态、技能和 MCP 服务名称）
- 客户端执行指派给本机智能体的任务并回写结果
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
- `POST/GET/PUT /api/roles` — 查询或更新固定角色
- `POST/GET/PATCH/DELETE /api/agents` — 管理智能体
- `POST /api/agents/:id/heartbeat` — 智能体心跳
- `POST /api/agents/report` — 客户端批量上报本机智能体，按“主机名:智能体标识”新增或更新
- `POST /api/agents/:id/health` — 探测智能体目标地址是否存活
- `POST/GET/DELETE /api/resources` — 管理共享资源
- `POST/GET/PATCH/DELETE /api/tasks` — 管理任务
- `GET /api/tasks/:id` — 查询单个任务
- `POST /api/tasks/claim` — 客户端领取本机智能体名下最早的一条待执行任务
- `POST /api/tasks/:id/finish` — 客户端上报执行结果，只在任务仍是执行中时生效
- `POST/GET/DELETE /api/workflows`、`POST /api/workflows/:id/run` — 管理工作流并转化为任务
- `POST/GET/PATCH/DELETE /api/teams` — 管理团队及其成员、流程绑定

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

### 智能体在线状态

客户端每次轮询会调用 `POST /api/agents/:id/heartbeat`。超过 `HEARTBEAT_STALE_MS`（默认 30 秒）没有心跳的智能体会显示为 `offline` 且不活跃；手动设为 `disabled` 的智能体不会被心跳改回在线。`isActive` 只反映最近一次探测的结果，心跳不会覆盖它。

客户端还会通过 `POST /api/agents/report` 按主机批量上报本机检测到的智能体：名称为 `智能体名@主机名`，带版本、运行状态、技能和 MCP 服务名称。重复上报不会产生重复记录，页面上修改的角色、禁用状态和探测配置不会被覆盖；某台主机不再上报的智能体会置为离线，不会被删除。上报说明见 `client/README.md`。

### 任务执行

客户端开启任务执行后，指派给本机智能体的需求会被自动领取并执行：

- 需求选定负责人并保存后，任务状态变为 `assigned`（待执行）；客户端领取后变为 `running`（执行中），结束后是 `completed` 或 `failed`。
- `cancelled` 表示已挂起。挂起会中止正在执行的任务，解除挂起后重新排队。
- 页面上能看到执行状态、执行者、用时、智能体的结论和完整输出，并可以“重新执行”。
- 智能体正常退出不代表任务做成了。它会在回复第一行报告“完成”或“未完成”，报告“未完成”的需求显示为未完成。

执行任务等于让主服务遥控客户端所在的机器，所以客户端只在主服务设置了 `API_TOKEN` 时才执行，并且需要每台机器自行开启。配置方法和支持的智能体见 `client/README.md`。

### 需求的所属团队

需求可以设置所属团队，团队就是智能团队页“团队”页签里的智能体团队。所属团队保存在任务的 `payload.teamId` 里，选填；需求迭代看板上方可以按团队筛选，卡片上会显示团队名，选了团队后负责人只列出该团队的成员。团队被删除后，相关需求归入“未分配团队”。

### 访问控制

接口默认不鉴权，且服务监听 `0.0.0.0`，请只在受信网络中这样使用。设置 `API_TOKEN` 后，除 `GET /api/health` 外的所有接口都需要携带 `Authorization: Bearer <token>`（或 `x-api-token`）：管理页面首次访问时会要求输入令牌，客户端在 `.env` 中配置同一个 `API_TOKEN`。

| 变量 | 说明 |
|---|---|
| `API_TOKEN` | 可选。设置后接口需要令牌 |
| `CORS_ORIGIN` | 可选。允许跨域访问接口的来源，多个用逗号分隔；留空时不允许跨域 |
| `HEARTBEAT_STALE_MS` | 智能体超过该毫秒数没有心跳时视为离线，默认 `30000` |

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
