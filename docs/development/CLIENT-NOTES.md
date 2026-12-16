# 客户端 UI 接入说明

专属 UI（水文工作台）已实现在仓库根目录的 `client.js`：零构建 IIFE，通过
`exports["./client"]` 暴露，不依赖 npm 包。本文记录接入清单与约束。

## 入口

1. `package.json` 的 `exports` 提供 `./client` 入口，`files` 包含 `client.js`（随包发布）。
2. `package.json` 声明 `dsh.client = { platform: "web" }`。
3. DSH 兼容范围写在**顶层** `engines.dsh`。DSH 的兼容检查只读这个位置；
   写在 `dsh.engines` 下不会被读取（会退回到按 peerDependencies 判断）。
   当前范围 `>=0.2.2-rc.1 <0.3.1-0`：兼容 0.2.2-rc.x 与 0.3.x。

   ```json
   "dsh": {
     "bundle": { "patch": "./cordis.patch.yml" },
     "client": { "platform": "web" }
   },
   "engines": {
     "node": ">=22",
     "dsh": ">=0.2.2-rc.1 <0.3.1-0"
   }
   ```

## 接入约定（0.2.2 与 0.3.x）

- 客户端模块通过 `window.__ModuleLoader__.load({ id, factory })` 注册，只
  `require('react')`；`apply(ctx)` 用 `ctx.slots.inject('sidebar.panellist', function* () { ... })`
  注册 `main`（keyed，key = 面板 id）与 `sidebar.panellist`（list，id = 面板 id）。
- 0.2.2-rc.x 提供 `connection.requestRejection`；从 0.2.3-alpha.1 起该方法被移除，
  改由 WebServer 路由的 `auth`（默认 `required`）配合宿主登录态把关，并把
  PeerScope 作为 handler 第三个参数传下来。`src/panel/routes.js` 按能力探测：
  有 `requestRejection` 时调用（0.2.2 路径），没有时退回同源检查 + Peer（0.3.x 路径）。

## 0.3.x 桌面端的转发形态

- 桌面壳用自定义协议 `dsh-app://app/` 加载页面；页面的相对请求
  （如 `/hydrosystem/api/snapshot`）由壳转发到宿主的 `http://127.0.0.1:<port>`，
  并带上宿主签发的 Cookie、把 `Origin` 改写成宿主自己的 origin。
- 宿主的 resource 路由收到的 `Request` 的 URL 是占位 origin `http://x/...`，
  真实权威只在 `Host` 头里。所以同源判断必须用 `Host` 头，不能拿
  `new URL(request.url).host` 去比，否则桌面端所有读请求都会被误判跨站。
- handler 路由收到的是 Node 的 `req`（`req.url` 是相对路径），真实 host 在
  `req.headers.host`；宿主认证门放行后还会把 Peer 作为第三个参数传进来，
  `/model-graph`、`/model-inspect`、`/model-approve` 用它判断「连接已经验证」。
- 前缀路由 `kind: 'prefix'` 的 `path` 要写不带尾斜杠的形式（宿主按 `p` 与
  `p/<anything>` 匹配）；写 `.../fonts/` 会去找 `.../fonts//`，字体全部 404。

## 约束

- 客户端代码必须自包含，**不得 import Host 侧模块**
  （`src/bridge/`、`src/artifacts/`、`src/env/` 都不能出现在客户端依赖图里）；
  需要数据时通过工具调用或插件自有 RPC 获取。
- 不要引入运行时 npm 依赖：保持零依赖，保证可安装、可打包、可语法检查。
