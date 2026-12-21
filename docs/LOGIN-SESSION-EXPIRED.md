# 登录失效（40010）处理说明

> 适用版本：v3.0.16 起（含自动重新登录、手动重新登录、重登后补跑当日任务）
> 面向对象：安全审计、运维、二次开发
> 代码基线：`src/ctyun/errors.ts`、`src/ctyun/client.ts`、`src/core/profile-manager.ts`、`src/services/tasks/scheduler.ts`、`src/routes/profiles.ts`、`src/infra/crypto.ts`

---

## 1. 背景与结论

天翼云电脑官方接口在会话失效时返回 **HTTP 200 + 业务码 `40010`「当前登录信息已过期，请重新登录」**。
旧代码只看 HTTP 状态码，导致 40010 被静默吞掉（积分/任务显示为 0、任务空转重试、兑换误判为商品不在售）。

当前版本对登录失效的处理分为三层：

| 层级 | 处理 | 结果 |
|---|---|---|
| 1. 识别 | 统一识别 40010（含加密响应 `edata` 场景）并抛出 `CtYunSessionExpiredError` | 不再静默吞错 |
| 2. 自愈 | 已保存加密密码的账号：`markSessionExpired` → `autoRelogin` → 成功则热更新凭证、重启保活 | 无需人工介入 |
| 3. 降级 | 无密码 / 需图形验证码 / 设备未绑定需短信 / 重登失败：状态置 `login_needed`，去重 Webhook 告警，等待手动「重新登录」 | 明确告知用户 |

每日任务（含 AI 对话）在鉴权失败时：**先尝试自动重登，成功则立即补跑一次当日任务**，避免当天直接丢失任务积分。

---

## 2. 触发点（哪里会发现 40010）

官方「登录态失效」识别集中在 [`src/ctyun/errors.ts`](../src/ctyun/errors.ts)：`SESSION_EXPIRED_CODE = 40010`、`CtYunSessionExpiredError`、`isSessionExpiredError`、`isSessionExpiredBody`、`looksLikeSessionExpired`。

| 位置 | 行为 |
|---|---|
| `src/ctyun/client.ts` → `requestApi` 及底层客户端方法 | `requestApi` 先处理响应解密（兼容 `{ edata }`）再判断 `code === 40010` 抛 `CtYunSessionExpiredError`；`getDesktopList` / `getDesktopState` / `connectDesktop` / `operateDesktop` 遇到 `CtYunSessionExpiredError` 立即上抛，不吞错、不继续遍历备用线路；`syncUserInfo` / `listOrderInstStatistics` 同样检测 `isSessionExpiredBody` 上抛 |
| `src/services/tasks/points.ts` | 积分余额 / 任务列表 / 积分明细接口：40010 先识别再抛，不当 0 积分处理 |
| `src/services/tasks/ai-chat.ts` | `getTicket` 返回 40010 直接上抛，不再继续 SSO 换票 |
| `src/services/reward/service.ts` | 商品目录 / 兑换统计（`queryOrderStatistics`）/ 下单遇 40010 上抛，不再退化成空目录或放行前置校验 |
| `src/services/tasks/service.ts` | 借用多账号拉取商品目录时，对遇 40010 的候选账号立即 `markSessionExpired`，不被其他有效账号掩盖 |
| `src/services/tasks/runner.ts` | 预查询 / AI 对话 / 汇总遇 `isSessionExpiredError` 不重试，直接上抛 |
| `src/services/tasks/scheduler.ts` | 每日任务（含补跑再失效）、自动兑换、商品目录及 09:00 早报四条链路捕获 40010 → 进入统一处理 |
| `src/services/watchdog/service.ts` | 探针检测 / 自愈唤醒遇 40010 立即停止看门狗并 `markSessionExpired`，不再无限空转 |
| `src/services/keepalive/service.ts` & `worker.ts` | 开机/唤醒/轮询/申票及 Worker 刷票遇 40010 立即停止当前重连并上报 `session:expired` → `markSessionExpired` |
| `src/routes/tasks.ts` & `src/routes/desktops.ts` | 任务/积分/手动对话/手动异步兑换/商品目录/电源操作/桌面重命名接口遇 40010 均调用 `markSessionExpired` 并回传 `errorCode=40010, loginNeeded=true` |
| `src/core/profile-manager.ts` → `_doReloadDesktops` | 拉取云电脑列表失败，优先用 `isSessionExpiredError` / `looksLikeSessionExpired` 及词边界鉴权匹配 → 直接 `markSessionExpired`（不先覆写为 `error` 破坏去重） |

> 说明：`looksLikeSessionExpired` 对 40010 使用词边界匹配，避免把 `140010`、手机号等子串误判为登录失效。

---

## 3. 统一失效入口：`markSessionExpired(accountName, reason, options)`

位置：`src/core/profile-manager.ts`（`markSessionExpired`）。

步骤：

1. 将账号状态置为 `login_needed`，记录 `lastError = reason`；仅当状态从非 `login_needed` 变化时写日志并 `notifyStatusChange()` 通知前端。
2. **优先自动重登**：当 `allowAutoRelogin !== false` 且 `canAutoRelogin(accountName)` 为真（账号存在 `passwordEnc`）时：
   - 若当前已有重登在途（`reloginInFlight`），直接返回等待在途结果；
   - 若未处于 5 分钟冷却期（`!isAutoReloginCoolingDown`），异步调用 `autoRelogin(accountName)` 并返回；
   - 若处于 5 分钟冷却期，仅在状态首次切换为 `login_needed` 时记一条 warn 日志（未配置 Webhook 时亦不刷屏），并继续执行第 3 步告警（不静默吞掉）。
3. 否则（无密码 / 冷却期跳过 / 自动失败路径传入 `allowAutoRelogin: false`）：按账号不可变主键去重发送 Webhook 告警（`expiredNotifiedAccounts`，成功恢复后清除）。

**注意**：此方法只改状态与告警，不主动停止保活 Worker（clink 长连与签名接口无关）。

---

## 4. 自动重新登录：`autoRelogin(accountName)`

位置：`src/core/profile-manager.ts`（`autoRelogin`）。

前置条件与防抖：

- 不可变主键索引（`resolveAccountKey`）：`reloginInFlight`、`lastAutoReloginAt`、`expiredNotifiedAccounts` 均以不可变 `acc.id` 为 key；重登异步返回时按 `lockKey` 反查最新账号名写入凭证，避免重登进行中重命名导致锁残留死锁或新凭证写丢，删除账号时同步清理；
- `reloginInFlight`：同一账号并发调用（含自动与手动重登之间）共享互斥锁，避免并发互相顶号或触发风控验证码；
- `lastAutoReloginAt`：**5 分钟冷却**，避免失效循环轰炸；
- `getStoredPassword()`：解密本地保存密码（无密码直接降级）。

流程：

1. 从 `acc.passwordEnc` 解出密码（`getLocalCredentialKey(Config.dataDir)` + `decryptSecret`）。
2. `passwordLogin()`：`client.getChallengeData()` → `client.login(user, password, challenge)`。
   - 若 `loginInfo.bondedDevice === false` → 回滚 `client.loginInfo` 到登录前状态，抛带 `needSms` 的错误（避免半成品未绑定态污染内存客户端）。
   - 若官方返回 `51040 / 51030 / 51031` → `client.login` 抛带 `needCaptcha` 的错误。
3. 成功 → `applyFreshLogin(accountName, loginInfo, 'auto')`（见第 6 节）。
4. 失败：
   - `needCaptcha || needSms` → 日志「自动重新登录被阻挡」，`markSessionExpired(..., { allowAutoRelogin: false })`；
   - 其他异常 → 日志「自动重新登录失败」，`markSessionExpired(..., { allowAutoRelogin: false })`；
   - 返回 `false`。

> 冷却说明：`applyFreshLogin` 成功后**不清理** `lastAutoReloginAt`，保留 5 分钟冷却，避免「重登成功但官方立即再返回 40010（被顶号/设备上限）」时反复重登的死循环。

---

## 5. 本地保存的登录密码（安全设计）

| 项 | 设计 |
|---|---|
| 存储字段 | `accounts.json` 中 `AccountConfig.passwordEnc`（密文） |
| 加密算法 | AES-256-GCM；载荷为 `base64(iv(12B) \| tag(16B) \| ciphertext)` |
| 密钥 | `data/credential.key`，首次按排他模式（`flag: 'wx'`, `mode: 0o600`）生成 32 字节随机密钥并进程内缓存；若已有密钥读取异常或长度不符则抛错拒绝覆盖，避免摧毁历史密文 |
| 落盘权限 | `accounts.json`、`config.json` 与 `sessions.json` 均经 `safeWriteFileSync(..., { mode: 0o600 })` 原子落盘 |
| 明文 | 不落盘：`AccountStore.upsert` / `AccountRepository.executeSave` 均 `delete password / rawPassword` |
| 导入/导出 | `exportConfigSafe` 与 `importConfigSafe` 均删除 `passwordEnc`，防止备份含密码密文或导入他机脏密文；导入后立即通过 `AccountStore.upsert` 同步内存运行态并落盘，无需重启即可生效 |
| API 响应 | `AccountSanitizer` 删除 `passwordEnc`（及 `loginInfo.secretKey` 等） |
| 控制台会话 | 登录颁发 256-bit 随机不透明 Token（`${ts}.${randomBytes(32)}`），严格以服务端 `sessions` 白名单 + 30 天时效校验（无 HMAC 复活回退）；登出立即永久吊销，经 `/api/auth/password` 或 `/api/config/system` 修改管理密码均调用 `invalidateAllSessions()` 清空旧会话 |
| 代理错误页 | `/desktop/:desktopCode` 所有 HTML 错误响应均经 `escapeHtml` 转义 `desktopCode`、`accountName` 与异常文案，阻断借 `SameSite=Lax` 触发的反射型 XSS |
| 用途 | 仅用于 `autoRelogin` / 手动 `reloginAccount` 复用密码 |

代码：`src/infra/crypto.ts`、`src/infra/fs.ts`、`src/config.ts`、`src/core/account-store.ts`、`src/services/account/repository.ts`、`src/services/account/sanitizer.ts`、`src/routes/auth.ts`、`src/routes/system.ts`、`src/routes/desktop-proxy.ts`、`src/server.ts`。

> 审计提示：`credential.key` 与 `accounts.json` 同目录，两者需同时保护（拿到两者即可解密密码）；容器部署时 `data/` 卷是唯一持久化位置。另 `exportConfigSafe` 虽已移除 `passwordEnc`，但为支持备份迁移仍保留 `loginInfo`（含 `secretKey` / `token`），导出 JSON 同样属于敏感文件，请妥善保管勿公开分享。

---

## 6. 凭证热更新：`applyFreshLogin(accountName, loginInfo, source)`

位置：`src/core/profile-manager.ts`（`applyFreshLogin`）。

1. 更新 `client.loginInfo`、`acc.loginInfo`、`state.loginInfo`；
2. 若 `loginInfo.mobilephone` 存在，同步 `acc.user` / `state.user`；
3. `state.status = 'online'`、`state.lastError = ''`；
4. 清除失效去重标记 `expiredNotifiedAccounts`；
5. `saveToDisk(true)`（立即持久化，写 `accounts.json`）；
6. `notifyStatusChange()` 通知前端；
7. 记日志：「登录凭证已自动刷新，正在重启保活」（auto）/「账号已重新登录成功，正在重启保活」（manual）；
8. 若 `acc.autoStart !== false`：停止该账号看门狗与旧保活 Worker → 异步 `reloadDesktops()` → `getPointsAndTasks()` → `notifyStatusChange()`。

---

## 7. 每日任务调度器的 40010 分支（重登后补跑）

位置：`src/services/tasks/scheduler.ts`。

```
每日任务执行
  ├─ 成功 → 写 lastRunDate=today，清 retry 字段，刷新积分
  └─ 异常
       ├─ isAuthError（40010 / looksLikeSessionExpired / 词边界 401 / 未登录 / 凭证失效 / 会话过期）
       │    ├─ canAutoRelogin(name) ? await autoRelogin(name) : false
       │    ├─ 重登成功 → 立即补跑一次 TaskRunner.executeDailyTasks(client, tConf)
       │    │     ├─ 成功 → lastRunDate=today，清 retry，刷新积分，日志「补跑每日任务完成」
       │    │     └─ 失败 → lastRunDate=today，清 retry，日志「补跑今日任务仍未成功（今日不再重试）」
       │    │              若再次为 40010 → markSessionExpired(name, retryMsg, { allowAutoRelogin: false })
       │    └─ 重登失败/不可用 → lastRunDate=today，清 retry，日志「登录凭证已失效，停止今日重试」
       │                          + markSessionExpired(name, errMsg, { allowAutoRelogin: false })
       └─ 其他异常 → 退避重试（每天最多 3 次，15 分钟退避）
```

兑换链路遇 40010：终止兑换重试并 `markSessionExpired`；商品目录全部账号失效时上抛，不做空目录降级。

> 设计目的：参考同类项目（CtYun-Keeper：AI 对话登录过期 → 重新登录 → 重试对话），避免「自动重登成功后当天任务已被锁定 `lastRunDate=today` 而丢失当日 AI 对话积分」。

---

## 8. 手动重新登录

### 接口

`POST /api/profiles/:id/relogin`（`src/routes/profiles.ts`）

请求体（可选）：

```json
{ "password": "可选，不传则复用已保存密码", "captchaCode": "可选，图形验证码" }
```

响应：

- 成功：`{ success: true, data: <脱敏账号状态>, msg: "重新登录成功，登录凭证已更新" }`
- 失败：`{ success: false, msg: "...", needCaptcha: true/false, needSms: true/false, needPassword: true/false }`

### 服务层

`ProfileManager.reloginAccount(accountName, { password?, captchaCode? })`：

- 与 `autoRelogin` 共用 `reloginInFlight` 锁（以 `acc.id` 为 key，`while` 循环等待直到真正拿锁；若前序重登成功且未传新密码则直接复用结果，避免多路并发手动重登穿透互斥锁）；
- 密码优先级：入参 `password` > 本地已保存密码（均无时返回 `needPassword: true`）；
- 成功：若传入新密码则更新 `passwordEnc`，随后 `applyFreshLogin(..., 'manual')`；
- 失败：按 `needCaptcha` / `needSms` / `needPassword` / 其他返回明确消息（不自动重登、不写冷却）。

### 前端

- 账号卡片固定有「重新登录」按钮（`web/src/views/ProfilesView.vue`）：调用 `store.reloginAccount(name)`；返回 `needCaptcha`、`needSms` 或 `needPassword` 时给出单次引导提示并自动打开登录弹窗走完整登录流程；
- 积分与任务弹窗（`web/src/components/dialogs/PointsTaskDialog.vue`）及任务/明细/手动对话/兑换调用（`web/src/stores/app.ts`）统一消费后端 `errorCode: 40010` / `loginNeeded: true`：自动同步账号状态并在弹窗内展示「去重新登录」入口；
- `login_needed` / `need_sms` 状态显示琥珀色徽标与「去认证」按钮（打开账号登录弹窗，支持密码 / 图形验证码 / 短信绑定 / 扫码）。

---

## 9. 状态流转

```
online ──40010──▶ markSessionExpired ──▶ login_needed
                        │
                        ├─ 有 passwordEnc → autoRelogin
                        │       ├─ 成功 → applyFreshLogin → online
                        │       └─ 失败/需验证码/需短信 → login_needed（+Webhook 去重告警）
                        └─ 无密码 → login_needed（+Webhook 去重告警）

login_needed ──手动 relogin / 控制台登录成功──▶ applyFreshLogin → online
login_needed ──拉取桌面列表成功（凭证仍有效）──▶ online（清除 lastError / 告警去重）
```

---

## 10. 日志与告警

- 日志（`Logger`，按账号字段 `account` 归属）：
  - `检测到登录态失效，正在尝试自动重新登录...`
  - `登录凭证已自动刷新，正在重启保活`
  - `自动重新登录被阻挡 (需要图形验证码 / 设备未绑定需短信): ...`
  - `自动重新登录失败: ...`
  - `自动重新登录成功，正在补跑今日任务一次`
  - `补跑每日任务完成: ...` / `自动重新登录后补跑今日任务仍未成功 (今日不再重试): ...`
  - `登录凭证已失效，停止今日重试，请重新登录: ...`
  - `账号登录态已失效，已跳过今日自动任务，请在控制台重新登录`
- Webhook（配置 `webhookUrl` 时）：
  - 标题：`天翼云电脑 - [账号] 登录态失效告警`
  - 内容包含：账号、错误详情、状态说明（code 40010）、请尽快登录 Web 控制台重新登录（或扫码登录）；
  - 去重：同一账号仅首次失效告警一次，重登成功 / 列表恢复 / 删除账号后自动解除去重。
- 接口错误：`routes/tasks.ts` 的 `handleTaskError` 对 40010 返回 `errorCode: 40010` 与 `loginNeeded: true`。

---

## 11. 边界与已知限制

| 场景 | 行为 |
|---|---|
| 扫码登录创建的账号（无保存密码） | `canAutoRelogin` 为 false，不尝试自动重登，直接 `login_needed` + 告警，需手动重新登录 / 去认证 |
| 自动重登遇图形验证码（51040/51030/51031） | 降级为 `login_needed`，提示手动完成验证（不会自动 OCR/破解） |
| 登录成功但设备未绑定（`bondedDevice=false`） | 抛 `needSms` → 降级为 `login_needed`，需手动短信绑定 |
| 重登成功后官方立刻又返回 40010 | 5 分钟冷却（`lastAutoReloginAt`）+ 并发去重（`reloginInFlight`）防止循环；冷却期内再次失效直接落 `login_needed` |
| 自动重登后补跑失败 | 当日不再重试（最多补跑一次），记录 warn |
| 自动重登成功但后台刷新（保活/积分）再次 40010 | 同上冷却保护，不会无限重登 |
| 保活 Worker | `markSessionExpired` 不主动停止 clink 长连（与签名接口无关）；凭证刷新后由 `applyFreshLogin` 重启保活 |

---

## 12. 验证记录

- `npx tsc --noEmit -p tsconfig.json`：通过
- `npm run build`：通过（web + embedded + server）
- 行为测试（scratch `verify.ts`，全部通过）：
  - AES-256-GCM 加解密往返与密钥持久化；
  - 登录密码密文落盘（`passwordEnc`），明文不落盘；
  - 40010 `markSessionExpired` 触发自动重登并更新 `secretKey`、状态复位 `online`；
  - 自动重登遇图形验证码 → 降级 `login_needed`，手动重登返回 `needCaptcha`；
  - 手动重登更新凭证并落盘；
  - 每日任务：不区分公众版/政企版，均执行 AI 对话；
  - 调度器：日任务抛 40010 → 自动重登 → 补跑一次成功（日志「补跑每日任务完成」），账号状态 `online`。
- 审计优化回归测试（全部通过）：
  - `getLocalCredentialKey` 损坏密钥拒覆盖保护与进程内缓存往返；
  - `importConfigSafe` 剔除外部 `passwordEnc`；
  - `CtYunClient` 全方法（`getDesktopList` / `getDesktopState` / `connectDesktop` / `operateDesktop` / `syncUserInfo` / `listOrderInstStatistics`）与 `queryOrderStatistics` 的 40010 原样上抛与线路短路；
  - 冷却期内再次 40010 显式记日志并下发去重 Webhook 告警；
  - 自动与手动重登共用 `reloginInFlight` 并发互斥、`needSms` 回滚半成品 `client.loginInfo`、无密码账号返回 `needPassword`；
  - `_doReloadDesktops` 去重不覆写状态、重命名/删除同步迁移与清理冷却；
  - `WatchdogService` / `KeepAliveWorker` 遇 40010 立即停止空转重连并上报失效；
  - `TasksService.getAvailableRewards` 候选账号失效即标记 `markSessionExpired`；
  - 重登进行中重命名账号不死锁且新凭证准确落到新账号名；3 路并发手动重登前序失败时严格串行（最大并发度 = 1）；未配置 Webhook 时冷却期日志仅记 1 次；
  - `importConfigSafe` 导入后立即可查运行态且剔除 `passwordEnc`；
  - 管理员登出彻底吊销旧 Token（不可复活）、经 `/api/config/system` 改密立即清空旧会话、`/desktop/:desktopCode` 错误页完成反射 XSS 转义。

---

## 13. 修订记录

| 版本 | 变更 |
|---|---|
| v3.0.17 | 全链路 40010 透传与看门狗/保活熔断；冷却期告警与去重修复；密钥排他创建与防覆盖、`0600` 落盘；不可变 `acc.id` 重登互斥锁；管理员随机 Token 彻底吊销、改密清会话与 `/desktop/:desktopCode` 反射 XSS 防护；前端重登弹窗回退与 40010 状态联动 |
| v3.0.16 | 调度器 40010 分支：自动重登成功后立即补跑一次当日任务；重登成功后保留冷却防止循环 |
| v3.0.15 | 回滚「公众版不自动做每日 AI 对话」的错误区分；所有版本恢复执行每日 AI 对话（保留自动/手动重登） |
| v3.0.14 | 新增 AES-256-GCM 加密保存登录密码、40010 自动重新登录、`POST /api/profiles/:id/relogin`、账号卡片「重新登录」按钮 |

---

## 14. 相关代码索引

| 主题 | 文件 |
|---|---|
| 40010 识别与错误类型 | `src/ctyun/errors.ts` |
| API 请求与客户端全方法 40010 上抛 | `src/ctyun/client.ts`（`requestApi`、`getDesktopList`、`getDesktopState`、`connectDesktop`、`operateDesktop`、`syncUserInfo`、`listOrderInstStatistics`） |
| 加密存储密码、会话与代理安全 | `src/infra/crypto.ts`、`src/infra/fs.ts`、`src/config.ts`、`src/core/account-store.ts`、`src/services/account/repository.ts`、`src/services/account/sanitizer.ts`、`src/routes/auth.ts`、`src/routes/system.ts`、`src/routes/desktop-proxy.ts`、`src/server.ts` |
| 失效标记 / 自动重登 / 手动重登 / 凭证热更新 | `src/core/profile-manager.ts`（`resolveAccountKey`、`markSessionExpired`、`autoRelogin`、`reloginAccount`、`applyFreshLogin`、`passwordLogin`、`storePassword`、`getStoredPassword`、`canAutoRelogin`、`isAutoReloginCoolingDown`） |
| 调度器 40010 分支、补跑与早报 | `src/services/tasks/scheduler.ts` |
| 任务/积分/商城目录聚合服务 | `src/services/tasks/service.ts` |
| 看门狗与保活 40010 熔断 | `src/services/watchdog/service.ts`、`src/services/keepalive/service.ts`、`src/services/keepalive/worker.ts` |
| 任务与桌面接口错误出口 | `src/routes/tasks.ts`、`src/routes/desktops.ts` |
| 手动重新登录接口 | `src/routes/profiles.ts`（`POST /api/profiles/:id/relogin`） |
| 前端状态、按钮与积分弹窗联动 | `web/src/stores/app.ts`（`reloginAccount`、`fetchPointsAndTasks`、`fetchPointDetailList`、`manualAiChatTask`、`manualRedeem`）、`web/src/views/ProfilesView.vue`、`web/src/components/dialogs/PointsTaskDialog.vue` |
| 任务执行器 | `src/services/tasks/runner.ts` |
| AI 对话 | `src/services/tasks/ai-chat.ts` |
| 积分/任务查询 | `src/services/tasks/points.ts` |
| 兑换 | `src/services/reward/service.ts` |
