<div align="center">

# ⚡ CTYUN-PRO

_✨ 天翼云电脑多账号极轻量保活 · 智能自动任务 · 现代化 Web 运维控制台 ✨_

<p align="center">
  <a href="https://github.com/myedunote/ctyun-pro/releases/latest">
    <img src="https://img.shields.io/github/v/release/myedunote/ctyun-pro?color=brightgreen&include_prereleases" alt="release">
  </a>
  <a href="https://github.com/myedunote/ctyun-pro/actions/workflows/build.yml">
    <img src="https://github.com/myedunote/ctyun-pro/actions/workflows/build.yml/badge.svg" alt="build">
  </a>
  <a href="https://github.com/myedunote/ctyun-pro/pkgs/container/ctyun-pro">
    <img src="https://img.shields.io/badge/docker-ghcr.io-blue?logo=docker" alt="docker pull">
  </a>
  <a href="https://nodejs.org/">
    <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg" alt="node">
  </a>
  <a href="https://github.com/myedunote/ctyun-pro/blob/main/LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license">
  </a>
  <a href="https://github.com/myedunote/ctyun-pro/stargazers">
    <img src="https://img.shields.io/github/stars/myedunote/ctyun-pro?color=yellow" alt="stars">
  </a>
</p>

<p align="center">
  <a href="#免责声明">免责声明</a> •
  <a href="#功能特性">功能特性</a> •
  <a href="#核心亮点">核心亮点</a> •
  <a href="#部署教程">部署教程</a> •
  <a href="#构建与发布">构建与发布</a> •
  <a href="#项目文档">项目文档</a> •
  <a href="#配置说明">配置说明</a> •
  <a href="#star-历史趋势">Star 历史趋势</a>
</p>

</div>

---

## 🛡️ 免责声明

1. **本项目仅供编程学习、技术研究与个人合法拥有的天翼云资源集中运维管理使用**。
2. 使用本项目时，使用者必须严格遵守天翼云官方相关用户服务协议与活动规范。**严禁将本项目用于未授权批量访问、网络攻击、商业牟利或任何侵犯第三方合法权益的行为**。
3. 本项目为开源软件，作者不对因使用本项目（包括但不限于账号异常、服务受限、积分清零、资源回收或数据丢失等）导致的任何直接或间接后果承担任何法律责任。
4. 使用者在部署与运行本项目时，即代表已充分理解并自愿承担可能产生的所有使用风险。

---

## 💡 功能特性

**CTYUN-PRO** 专为多账号集中运维天翼云电脑而生，基于现代化全栈架构构建，提供稳定、安全且自动化的云电脑管理体验：

- 🖥️ **Web 原生免密远程控制**：无需安装任何官方客户端或第三方插件，支持直接在浏览器中免密、秒级直连操控云电脑桌面（`/desktop/:id`）；集成 W3C Keyboard Lock API 独占捕获系统快捷键（Alt+Tab、Win 键、Ctrl+W 等），操作体验完全媲美本地真机；
- ⚡ **原生协议通信架构**：采用高效的原生协议长连与通信机制，系统运行资源开销极低，单容器仅需几十兆内存，保障在各类服务器及轻量 VPS 环境中持久稳定运行；
- 🔐 **官方加密链路对齐**：完整接入官方 `negotiationEncKey` 密钥协商（RSA-2048 + AES-CBC 请求体加密 / `eUrlParams` / `edata` 响应解密），与官方 Web 端通信逐字段一致；
- 📋 **结构化实时日志**：账号/桌面结构化字段、同类日志自动折叠计数与 stdout 镜像输出，容器内 `docker logs` 直接可读；
- 🎯 **日常任务解耦自动化**：每日自动 AI 对话互动（+100 积分）与云电脑静默保活高度解耦，支持 03:00~06:00 随机错峰调度执行；无论公众版还是政企版账号均正常自动执行每日 AI 对话任务；
- 🔄 **登录态自愈与重新登录**：账号登录凭证（40010）失效时优先使用本地加密保存的密码自动重新登录并热更新凭证、重启保活；遇图形验证码/短信验证时自动降级，账号卡片提供「重新登录」按钮与 `/api/profiles/:id/relogin` 接口手动刷新登录凭证；
- 🛡️ **双向感知与智能避让机制**：精准感知真机客户端登录（4001 / Type 119）及前台 Web 直连视窗接入，后台自动优雅断开让位，前台关闭后毫秒级恢复，彻底杜绝多端互踢冲突；
- 🎲 **拟真离散离线防风控**：内置全局并发门禁与请求间隔微抖动，多账号随机离散执行，消除批量机器人并发特征；
- 🎁 **全自动积分策略兑换**：支持按周期策略自动兑换数据盘永久扩容包或时长包，资产收益全自动收拢入库。

> 💡 **镜像地址**：
> - **GitHub 官方源（海外/默认）**：`ghcr.io/myedunote/ctyun-pro:latest`
> - **国内加速**：可自行配置阿里云 ACR 等镜像仓库，工作流支持通过 `ACR_REGISTRY` / `ACR_NAMESPACE` / `ACR_USERNAME` / `ACR_PASSWORD` 自动推送，详见[构建与发布](#构建与发布)。

---

## 🌟 核心亮点

- 🖥️ **Web 原生免密远程控制**：浏览器新标签页一键直连操控桌面，独占锁定系统级快捷键，沉浸式办公操控体验。
- ⚡ **顶级 RESTful 架构**：全栈统一为 `desktop` 顶级标准体系，提供干净规范的 `/desktop/:id` 直连与 `/api/desktops/*` 管理接口。
- 🔄 **日常任务全自动**：每日 03:00~06:00 随机错峰自动完成 AI 对话互动（+100 积分），后台静默维持客户端长连保活。
- ⏱️ **任务与保活解耦**：AI 对话秒级完成；保活由独立长连接平滑维持 30s 活跃心跳，无需反复重登。
- 🛡️ **智能防顶号让位**：遇到用户真机客户端或前台网页操作时，后台智能感知并主动避让，杜绝多端互踢。
- 🎲 **定时错峰防风控**：多账号执行内置随机执行抖动，避免同一时间并发请求触发官方接口频控。
- 🎁 **全自动积分兑换**：支持按策略自动定时兑换云电脑硬盘扩容包、时长包或优惠券。
- 📊 **现代化精致面板**：基于 Vue 3 + Tailwind CSS 构建，状态实时看板、日志折叠置底、移动端完美适配。
- 🔐 **协议级加密通信**：请求体全量加密与响应解密，链路安全性与官方客户端完全对齐。
- 🔔 **多渠道消息推送**：支持企业微信、飞书、钉钉、Bark、Server酱、Telegram 等主流通知推送。

---

## 🚀 部署教程

### 方式一：Docker 一键部署（首选推荐 👍）

```bash
docker run -d \
  --name ctyun-pro \
  --restart unless-stopped \
  -p 3088:3088 \
  -v /data/ctyun-pro:/app/data \
  ghcr.io/myedunote/ctyun-pro:latest
```

启动成功后，浏览器访问：`http://你的服务器IP:3088`
- **默认管理密码**：默认免密直接访问（可在控制台「系统设置」中随时设置密码保护，或在启动容器时通过环境变量 `ADMIN_PASSWORD` 指定）

> 💡 国内服务器如拉取 GHCR 较慢，可参考[构建与发布](#构建与发布)配置自己的阿里云 ACR 镜像源，或使用代理加速。

---

### 方式二：Docker Compose 编排部署

创建 `docker-compose.yml`：

```yaml
version: '3.8'

services:
  ctyun-pro:
    image: ghcr.io/myedunote/ctyun-pro:latest
    container_name: ctyun-pro
    restart: unless-stopped
    ports:
      - "3088:3088"
    volumes:
      - ./data:/app/data
```

启动命令：
```bash
docker compose up -d
```

---

### 方式三：Linux 一键安装脚本（免 Docker / systemd 守护）

适用于小内存 VPS 或无 Docker 环境的 Linux 宿主机：

```bash
curl -fsSL https://raw.githubusercontent.com/myedunote/ctyun-pro/main/install.sh | bash
```

- 自动识别系统架构，下载单文件并自动注册为开机自启系统服务；
- 管理命令：
  ```bash
  systemctl restart ctyun-pro   # 重启服务
  systemctl status ctyun-pro    # 查看运行状态
  journalctl -u ctyun-pro -f    # 查看实时日志
  ```

---

### 方式四：Windows 桌面原生运行

1. 前往 [GitHub Releases](https://github.com/myedunote/ctyun-pro/releases) 下载最新版本的 `ctyun-pro-windows-x64.exe`；
2. 项目已贴心内置一键启动脚本 [`start-windows.bat`](start-windows.bat)：将脚本与 exe 放置于同一目录下，双击 `start-windows.bat` 即可自动完成数据目录初始化、环境配置并在默认浏览器中秒开控制台（`http://127.0.0.1:3088`）。

---

## 🏗️ 构建与发布

仓库内置 GitHub Actions 工作流 [`.github/workflows/build.yml`](.github/workflows/build.yml)，无需本地环境即可产出全部发布物：

| 触发条件 | 构建产物 | 发布行为 |
|---|---|---|
| push `main` / `dev` | 三平台独立二进制 + Docker 镜像 | 二进制上传 Actions Artifact；镜像推送 GHCR |
| push tag `v*` | 三平台独立二进制 + Docker 镜像 | 自动创建 GitHub Release（含 `SHA256SUMS`）；镜像追加版本 tag |
| PR → `main` | 三平台独立二进制 | 仅上传 Artifact，不推送镜像 |
| `workflow_dispatch` | 三平台独立二进制 + Docker 镜像 | 手动触发，按当前 ref 推送 |

- **二进制产物**：`ctyun-pro-linux-amd64`、`ctyun-pro-linux-arm64`、`ctyun-pro-windows-x64.exe`
- **GHCR 镜像**：`ghcr.io/myedunote/ctyun-pro:latest`（main）、`:dev`（dev）、`:vX.Y.Z`（tag）
- **可选阿里云 ACR**：在仓库 `Settings → Secrets and variables → Actions` 中配置后自动启用；未配置时自动跳过：
  - Variables：`ACR_REGISTRY`（如 `registry.cn-hangzhou.aliyuncs.com`）、`ACR_NAMESPACE`
  - Secrets：`ACR_USERNAME`、`ACR_PASSWORD`

发布新版本：

```bash
git tag v3.0.14
git push origin v3.0.14
```

---
## 📚 项目文档

- [登录失效（40010）处理说明](docs/LOGIN-SESSION-EXPIRED.md)：识别 → 自动重新登录 → 凭证热更新 → 调度器重登后补跑 → 手动重新登录 → 安全存储 → 边界与验证记录，供安全审计与后期维护查阅。


## ⚙️ 配置说明

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `PORT` / `CTYUN_PORT` | `3088` | Web 控制台与服务监听端口 |
| `HOST` | `0.0.0.0` | 服务监听地址 |
| `CTYUN_DATA_DIR` | `/app/data`（Docker）/ `./data` | 数据持久化与配置文件目录 |
| `ADMIN_PASSWORD` | 空 | 控制台管理密码（首次启动时生效，也可在控制台设置） |
| `CTYUN_HEARTBEAT_INTERVAL_MS` | `30000` | 保活活跃心跳间隔（建议 5000~60000） |
| `CTYUN_LOG_STDOUT` | 开启 | 设为 `0` 关闭日志标准输出镜像 |

系统遵循**纯文件式配置设计**，账号信息、任务策略、兑换规则与 Webhook 通知均在 Web 控制台随时调整并持久化保存，容器升级重建数据零丢失。

---

## 🌟 Star 历史趋势

[![Star History Chart](https://api.star-history.com/svg?repos=myedunote/ctyun-pro&type=Date)](https://github.com/myedunote/ctyun-pro/stargazers)

---

## 📄 开源许可证

本项目基于 [MIT License](LICENSE) 开源发布。原 CTYUN-PRO 项目的版权归其原作者所有，二次开发与修改部分的版权归本仓库维护者所有，具体见 [LICENSE](LICENSE)。

---

## 鸣谢 / 参考项目

本项目在功能与协议设计过程中参考了开源项目 [muyicn/ctyun-dashboard](https://github.com/muyicn/ctyun-dashboard)，特此致谢。