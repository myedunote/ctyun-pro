import {
  normalizeUseStatusText,
  type CtYunClient,
  type Desktop,
  type LoginInfo,
  type PowerOperation,
} from '../ctyun/client.js';
import { isSessionExpiredError, looksLikeSessionExpired } from '../ctyun/errors.js';
import { KeepaliveService } from '../services/keepalive/service.js';
import { WatchdogService } from '../services/watchdog/service.js';
import { Logger, type LogItem, type LogLevel, type LogMeta } from '../infra/logger.js';
import type { PointsSummary } from '../services/tasks/points.js';
import { TaskScheduler } from '../services/tasks/scheduler.js';
import { TasksService } from '../services/tasks/service.js';
import type { RewardItem } from '../services/reward/service.js';
import { errorText } from '../infra/http.js';
import { getCstDateString } from '../infra/time.js';
import { NotifyService } from '../infra/notify.js';
import { WebActiveTracker } from '../services/desktop/web-active.js';
import { DesktopPowerTracker } from '../services/desktop/power-tracker.js';
import { AccountStore } from './account-store.js';
import { DesktopResolver } from './desktop-resolver.js';
import { Config, type AccountConfig } from '../config.js';
import type { ManagedAccount, ManagedDesktopState } from '../types.js';
import { getLocalCredentialKey, encryptSecret, decryptSecret } from '../infra/crypto.js';

export { type ManagedAccount } from '../types.js';

/** Web 避让心跳续期水位：代理页每 5s 心跳续期，剩余 >285s 视为活跃期（容忍 2 次丢包），不展示恢复倒计时 */
const WEB_YIELD_COUNTDOWN_THRESHOLD_SEC = 285;

/** 自动重新登录冷却时长（5 分钟，避免被顶号/设备上限场景反复循环轰炸） */
const AUTO_RELOGIN_COOLDOWN_MS = 5 * 60 * 1000;

/** 官方桌面数据 → 托管态 (保留既有运行状态与心跳) */
function mergeDesktopState(d: Desktop, old?: ManagedDesktopState): ManagedDesktopState {
  return {
    desktopId: d.desktopId,
    desktopName: d.desktopName,
    desktopCode: d.desktopCode,
    useStatusText: d.useStatusText,
    objType: d.objType,
    objId: d.objId || d.poolId,
    poolId: d.poolId,
    isPool: d.isPool,
    connectMaster: d.connectMaster,
    connectUrl: d.connectUrl,
    backupurl: d.backupurl,
    imageName: d.imageName || '',
    flavorName: d.flavorName || d.desktopName || '',
    prodGroupName: d.prodGroupName || '',
    status: old?.status || 'idle',
    lastHeartbeat: typeof old?.lastHeartbeat === 'string' ? old.lastHeartbeat : undefined,
  };
}

/** 托管态 → 持久化快照 (剔除瞬时运行状态) */
function toPersistedDesktop(d: ManagedDesktopState): ManagedDesktopState {
  return {
    desktopId: d.desktopId,
    desktopName: d.desktopName,
    desktopCode: d.desktopCode,
    useStatusText: d.useStatusText,
    objType: d.objType,
    objId: d.objId,
    poolId: d.poolId,
    isPool: d.isPool,
    connectMaster: d.connectMaster,
    connectUrl: d.connectUrl,
    backupurl: d.backupurl,
    imageName: d.imageName,
    flavorName: d.flavorName,
    prodGroupName: d.prodGroupName,
    status: d.status,
    lastHeartbeat: d.lastHeartbeat,
  };
}

/**
 * 账号与系统顶层业务门面
 * 组合 AccountStore(数据) + DesktopResolver(寻址) + 保活/看门狗/任务/电源/避让服务
 */
export class ProfileManager {
  private readonly store = new AccountStore();
  private readonly resolver = new DesktopResolver({
    iterateStates: () => this.store.states.entries(),
    iterateConfiguredDesktops: () =>
      (function* (accounts: Map<string, AccountConfig>) {
        for (const [name, acc] of accounts.entries()) yield [name, acc.desktops || []] as [string, Array<{ desktopCode?: string; desktopId?: string }>];
      })(this.store.accounts),
    reloadDesktops: (name) => this.reloadDesktops(name),
    getAccountNames: () => Array.from(this.store.accounts.keys()),
    getState: (name) => this.store.states.get(name),
  });

  private logger = new Logger();
  private keepaliveService: KeepaliveService;
  private watchdogService: WatchdogService;
  private taskScheduler: TaskScheduler;
  private statusListeners: Set<() => void> = new Set();
  private expiredNotifiedAccounts: Set<string> = new Set();
  private manualShutdownDesktops: Set<string> = new Set();
  private reloadDesktopsPromises: Map<string, Promise<void>> = new Map();
  /** 自动重新登录进行中的账号去重 */
  private reloginInFlight: Map<string, Promise<boolean>> = new Map();
  /** 上次自动重登尝试时间 (冷却，避免 40010 循环轰炸) */
  private lastAutoReloginAt: Map<string, number> = new Map();

  private webActiveTracker = new WebActiveTracker();
  private powerTracker: DesktopPowerTracker;
  private tasksService: TasksService;

  public get adminPassword(): string {
    return this.store.adminPassword;
  }
  public set adminPassword(v: string) {
    this.store.adminPassword = v;
  }

  public get webhookUrl(): string {
    return this.store.webhookUrl;
  }
  public set webhookUrl(v: string) {
    this.store.webhookUrl = v;
  }

  public get rewardsCache(): RewardItem[] {
    return this.store.rewardsCache;
  }

  constructor() {
    this.keepaliveService = new KeepaliveService(this.logger, () => this.notifyStatusChange());
    this.watchdogService = new WatchdogService({ profileManager: this, logger: this.logger });
    this.taskScheduler = new TaskScheduler(this, this.logger);

    const store = this.store;
    this.tasksService = new TasksService({
      logger: this.logger,
      get rewardsCache() {
        return store.rewardsCache;
      },
      get rewardsCacheUpdatedAt() {
        return store.rewardsCacheUpdatedAt;
      },
      getAccountNames: () => Array.from(store.accounts.keys()),
      setRewardsCache: (items) => store.setRewardsCache(items),
      getClient: (name) => this.getClient(name),
      getAccount: (name) => store.accounts.get(name),
      getAccountState: (name) => store.states.get(name),
      findDesktopByCode: (code) => this.findDesktopByCode(code),
      reloadDesktops: (name) => this.reloadDesktops(name),
      saveToDisk: () => this.saveToDisk(),
      notifyStatusChange: () => this.notifyStatusChange(),
      cacheTodayPoints: (name, points, date, summary) => {
        store.todayPointsCache.set(name, { todayPoints: points, date, summary, updatedAt: Date.now() });
      },
      setTodayPoints: (name, points) => {
        const st = store.states.get(name);
        if (st) st.todayPoints = points;
      },
      markSessionExpired: (name, reason) => this.markSessionExpired(name, reason),
    });

    this.powerTracker = new DesktopPowerTracker(this.logger, {
      getClient: (name) => this.getClient(name),
      hasAccount: (name) => store.accounts.has(name),
      getDesktopState: (name, dId) => {
        const state = store.states.get(name);
        return state?.desktops.find((d) => String(d.desktopCode) === String(dId) || String(d.desktopId) === String(dId));
      },
      notifyStatusChange: () => this.notifyStatusChange(),
      onPowerOnSuccess: (name) => {
        setTimeout(() => this.reloadDesktops(name).catch(() => {}), 2000);
      },
      onPowerTimeout: (name) => {
        this.reloadDesktops(name).catch(() => {});
      },
    });

    this.loadFromDisk();
    this.taskScheduler.start();

    // 让位事件 → 启动自愈看门狗探针 (前提：账号未停用且桌面未被手动关机或前台Web直连)
    this.keepaliveService.on('desktop:paused', ({ accountName, desktopId, desktopCode }) => {
      const targetCode = String(desktopCode || desktopId || '');
      const acc = this.store.accounts.get(accountName);
      if (!acc || acc.autoStart === false) return;
      if (this.isManualShutdown(targetCode) || this.isManualShutdown(String(desktopId))) return;
      if (this.isWebUserActive(targetCode) || this.isWebUserActive(String(desktopId))) return;
      this.watchdogService.startWatchdog(accountName, targetCode);
    });

    // 启动等待超时 → 同样转交自愈看门狗 (覆盖从未建立连接的桌面: 无让位事件也需接管兜底)
    this.keepaliveService.on('desktop:startTimeout', ({ accountName, desktopId, desktopCode }) => {
      const targetCode = String(desktopCode || desktopId || '');
      const acc = this.store.accounts.get(accountName);
      if (!acc || acc.autoStart === false) return;
      if (this.isManualShutdown(targetCode) || this.isManualShutdown(String(desktopId))) return;
      if (this.isWebUserActive(targetCode) || this.isWebUserActive(String(desktopId))) return;
      this.watchdogService.startWatchdog(accountName, targetCode);
    });

    // 保活连接刷票遇 40010 → 统一走登录态失效入口，避免 30s 无限重试轰炸
    this.keepaliveService.on('session:expired', ({ accountName, reason }) => {
      this.markSessionExpired(accountName, reason);
    });
  }

  public getWatchdogService(): WatchdogService {
    return this.watchdogService;
  }

  public getKeepaliveService(): KeepaliveService {
    return this.keepaliveService;
  }

  public findDesktopByCode(desktopCode: string) {
    return this.resolver.find(desktopCode);
  }

  public async resolveDesktop(desktopCode: string, accountHint?: string) {
    return this.resolver.resolve(desktopCode, accountHint);
  }

  public touchWebUserActive(accountName: string, desktopCode: string, durationSec: number = 300): void {
    const matched = this.findDesktopByCode(desktopCode);
    const matchedAccount = accountName || matched?.accountName;
    if (!matchedAccount) return;

    const canonicalKey = matched?.desktop?.desktopCode || desktopCode;
    const pauseAll = () => {
      // desktopCode 与数字 desktopId 双寻址，保活与探针需按两种标识逐一停止
      this.keepaliveService.pauseWorkerForDesktop(matchedAccount, canonicalKey);
      if (matched?.desktop?.desktopId) {
        this.keepaliveService.pauseWorkerForDesktop(matchedAccount, String(matched.desktop.desktopId));
      }
      this.watchdogService.stopWatchdog(matchedAccount, canonicalKey);
      const matchedId = matched?.desktop?.desktopId || canonicalKey;
      this.watchdogService.stopWatchdog(matchedAccount, String(matchedId));
      if (matched?.desktop?.desktopCode) {
        this.watchdogService.stopWatchdog(matchedAccount, String(matched.desktop.desktopCode));
      }
    };
    const resume = () => {
      this.resumeDesktopKeepalive(matchedAccount, canonicalKey).catch(() => {});
    };

    this.webActiveTracker.touchWebActive(canonicalKey, pauseAll, durationSec, resume);
    this.notifyStatusChange();
  }

  /**
   * 恢复指定桌面的保活；Worker 已被移除时回退为整账号重新同步，确保必然恢复
   */
  public async resumeDesktopKeepalive(accountName: string, desktopCode: string): Promise<void> {
    const acc = this.store.accounts.get(accountName);
    if (!acc || acc.autoStart === false) return;
    const resumed = await this.keepaliveService.resumeWorkerForDesktop(accountName, desktopCode);
    if (!resumed) {
      this.logger.addLog('info', '前台操作结束，保活通道不存在，正在重新同步建立', { account: accountName });
      await this.reloadDesktops(accountName);
    }
  }

  public releaseWebUserActive(accountName: string, desktopCode: string, delaySec: number = 20): void {
    const matched = this.findDesktopByCode(desktopCode);
    const matchedAccount = accountName || matched?.accountName;
    if (!matchedAccount) return;

    const canonicalKey = matched?.desktop?.desktopCode || desktopCode;
    this.webActiveTracker.releaseWebActive(canonicalKey, delaySec, async () => {
      await this.resumeDesktopKeepalive(matchedAccount, canonicalKey);
      this.notifyStatusChange();
    });
  }

  public isWebUserActive(desktopCode: string): boolean {
    const matched = this.findDesktopByCode(desktopCode);
    const canonicalKey = matched?.desktop?.desktopCode || desktopCode;
    return this.webActiveTracker.isWebActive(canonicalKey);
  }

  public getWebUserActiveRemainingSec(desktopCode: string): number {
    const matched = this.findDesktopByCode(desktopCode);
    const canonicalKey = matched?.desktop?.desktopCode || desktopCode;
    return this.webActiveTracker.getRemainingActiveSec(canonicalKey);
  }

  public isManualShutdown(desktopCode: string): boolean {
    return this.manualShutdownDesktops.has(desktopCode);
  }

  public setManualShutdown(desktopCode: string, manual: boolean): void {
    if (manual) this.manualShutdownDesktops.add(desktopCode);
    else this.manualShutdownDesktops.delete(desktopCode);
  }

  public async renameDesktop(desktopCode: string, newNickName: string): Promise<boolean> {
    const trimmed = (newNickName || '').trim();
    if (!trimmed) throw new Error('云电脑名称不能为空');

    const matched = this.findDesktopByCode(desktopCode);
    if (!matched) throw new Error('未找到指定云电脑');

    const { accountName, desktop } = matched;
    const client = this.getClient(accountName);
    if (!client.loginInfo) throw new Error(`账号 [${accountName}] 未登录`);

    const dId = String(desktop.desktopId || desktop.desktopCode);
    const oldName = desktop.desktopName || desktop.desktopCode;

    await client.modifyDesktopNickName(dId, trimmed);

    desktop.desktopName = trimmed;
    const state = this.store.states.get(accountName);
    const target = state?.desktops.find((d) => String(d.desktopCode) === String(desktopCode) || String(d.desktopId) === dId);
    if (target) target.desktopName = trimmed;

    const acc = this.store.accounts.get(accountName);
    const targetConfig = acc?.desktops?.find((d) => String(d.desktopCode) === String(desktopCode) || String(d.desktopId) === dId);
    if (targetConfig) targetConfig.desktopName = trimmed;

    this.saveToDisk();
    this.notifyStatusChange();
    this.logger.addLog('info', `云电脑名称已修改 (原名: ${oldName})`, { account: accountName, desktop: trimmed });
    return true;
  }

  // ---- 日志与状态订阅 ----

  public addLog(level: LogLevel, message: string, meta: LogMeta = {}): void {
    this.logger.addLog(level, message, meta);
  }

  public getRecentLogs(): LogItem[] {
    return this.logger.getRecentLogs();
  }

  public clearLogs(): void {
    this.logger.clearLogs();
  }

  public subscribeLogs(listener: (log: LogItem) => void): () => void {
    return this.logger.subscribe(listener);
  }

  public subscribeStatus(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  public notifyStatusChange(): void {
    for (const listener of this.statusListeners) {
      try {
        listener();
      } catch {}
    }
  }

  // ---- 账号数据访问 ----

  public getAllAccounts(): Map<string, AccountConfig> {
    return this.store.getAllAccounts();
  }

  public getAccount(keyOrId: string): AccountConfig | undefined {
    return this.store.getAccount(keyOrId);
  }

  public getClient(keyOrId: string): CtYunClient {
    return this.store.getClient(keyOrId);
  }

  public getAccountState(keyOrId: string): ManagedAccount | undefined {
    return this.store.getAccountState(keyOrId);
  }

  public sanitizeLoginInfo(info?: LoginInfo): LoginInfo | undefined {
    return this.store.sanitizeLoginInfo(info);
  }

  public sanitizeAccount(accountOrState: ManagedAccount | AccountConfig): ManagedAccount;
  public sanitizeAccount(accountOrState?: ManagedAccount | AccountConfig): ManagedAccount | undefined;
  public sanitizeAccount(accountOrState?: ManagedAccount | AccountConfig): ManagedAccount | undefined {
    return this.store.sanitizeAccount(accountOrState);
  }

  /**
   * 对外账号摘要：同步最新配置、计算今日积分，并附加探针/避让运行态
   */
  public getAccountsSummary(): ManagedAccount[] {
    const store = this.store;
    for (const [name, acc] of store.accounts.entries()) {
      const state = store.states.get(name);
      if (!state) continue;
      if (!state.id && acc.id) state.id = acc.id;
      if (acc.loginInfo?.mobilephone) {
        state.user = acc.loginInfo.mobilephone;
        acc.user = acc.loginInfo.mobilephone;
      }
      if (!acc.taskConfig) acc.taskConfig = { enabled: true, aiChat: true };
      state.autoStart = acc.autoStart;
      state.taskConfig = acc.taskConfig;
      state.redeemConfig = acc.redeemConfig;

      // 跨天保护：缓存日期与东八区当日不一致时直接归零
      const pts = store.todayPointsCache.get(name);
      const todayStr = getCstDateString();
      state.todayPoints = pts && pts.date === todayStr ? (pts.todayPoints ?? 0) : 0;
    }

    return Array.from(store.states.values()).map((state) => {
      const sanitized = this.sanitizeAccount(state);
      if (sanitized.desktops && sanitized.name) {
        sanitized.desktops = sanitized.desktops.map((d) => {
          const dKey = String(d.desktopCode || d.desktopId || '');
          const info = this.watchdogService.getWatchdogInfo(sanitized.name, dKey);
          const webActive =
            this.webActiveTracker.isWebActive(String(d.desktopCode || '')) ||
            this.webActiveTracker.isWebActive(String(d.desktopId || ''));
          const webActiveRemaining = Math.max(
            this.webActiveTracker.getRemainingActiveSec(String(d.desktopCode || '')),
            this.webActiveTracker.getRemainingActiveSec(String(d.desktopId || '')),
          );
          const next: typeof d = { ...d };

          if (info) {
            next.watchdog = {
              active: true,
              currentIntervalSec: info.currentIntervalSec,
              nextProbeSec: info.nextProbeSec,
              failRounds: info.failRounds,
            };
          }
          if (webActive || info || d.status === 'paused') {
            const probeSec = info?.nextProbeSec;
            // 心跳活跃续期期输出 0(不展示倒计时),规避数字在 300s 附近循环跳动；失联后 remainingSeconds 真实递减
            const remainingSec = webActive
              ? (webActiveRemaining > WEB_YIELD_COUNTDOWN_THRESHOLD_SEC ? 0 : webActiveRemaining)
              : (typeof probeSec === 'number' && probeSec > 0 ? probeSec : (d.status === 'paused' ? 300 : 0));

            next.yieldStatus = {
              active: true,
              yielding: true,
              reason: webActive ? '前台浏览器直连操作中，后台已主动让位' : '检测到外部客户端在线，后台已主动让位',
              remainingSeconds: remainingSec,
            };
          }
          return next;
        });
      }
      return sanitized;
    });
  }

  /** 0 点跨天重置今日积分缓存 (纯本地归零，不请求官方接口) */
  public resetTodayPointsAtMidnight(): void {
    this.store.resetTodayPoints(getCstDateString());
    this.logger.addLog('info', '已跨天 00:00，今日积分已归零重置', {});
    this.notifyStatusChange();
  }

  // ---- 账号生命周期 ----

  public async startAccount(accountName: string): Promise<void> {
    const acc = this.store.accounts.get(accountName);
    const state = this.store.states.get(accountName);
    if (!acc || !state) throw new Error(`未找到账号: ${accountName}`);

    const client = this.getClient(accountName);
    if (!client.loginInfo) {
      state.status = 'login_needed';
      throw new Error(`账号未登录，请在控制台输入验证码登录`);
    }

    this.watchdogService.stopWatchdogsForAccount(accountName);

    // 先同步状态并广播，避免前端等待外部网络 I/O
    acc.autoStart = true;
    this.saveToDisk();
    state.status = 'online';
    this.notifyStatusChange();

    this.reloadDesktops(accountName).catch((err) => {
      this.logger.addLog('warn', `同步云电脑列表失败: ${err.message}`, { account: accountName });
    });
    this.getPointsAndTasks(accountName)
      .then(() => this.notifyStatusChange())
      .catch(() => {});
  }

  public stopAccount(accountName: string): void {
    const acc = this.store.accounts.get(accountName);
    if (acc) acc.autoStart = false;
    // 清空在途同步标记，防止停机后飞行中的 reloadDesktops 重建 Worker
    this.reloadDesktopsPromises.delete(accountName);
    this.keepaliveService.stopWorkers(accountName);
    this.watchdogService.stopWatchdogsForAccount(accountName);
    this.powerTracker.clearForAccount(accountName);
    this.saveToDisk();

    const state = this.store.states.get(accountName);
    if (state) {
      state.status = 'idle';
      for (const d of state.desktops) d.status = 'stopped';
    }
    this.logger.addLog('warn', '保活已手动停止 (静默模式：无探针、无长连)', { account: accountName });
    this.notifyStatusChange();
  }

  public async stopAll(): Promise<void> {
    this.taskScheduler.stop();
    this.keepaliveService.stopAll();
    this.watchdogService.stopAll();
    this.powerTracker.clearAll();
    this.webActiveTracker.clearAll();
    this.saveToDisk(true);
  }

  public async operateDesktop(accountName: string, desktopCode: string, operation: PowerOperation): Promise<string> {
    const state = this.store.states.get(accountName);
    const client = this.getClient(accountName);
    const codeStr = String(desktopCode).trim();
    const desktop = state?.desktops.find((item) => String(item.desktopCode) === codeStr);
    if (!state || !desktop || !client.loginInfo) throw new Error('未找到可操作的云电脑或账号未登录');

    const canonicalDesktopCode = desktop.desktopCode;
    const requestApiDesktopId = desktop.desktopId;

    const isShutdown = operation === 'shutdown' || operation === 'off' || operation === 'stop';
    const isReset = operation === 'reset' || operation === 'reboot' || operation === 'restart';

    if (isShutdown || isReset) {
      if (isShutdown) this.setManualShutdown(canonicalDesktopCode, true);
      this.keepaliveService.stopWorkerForDesktop(accountName, canonicalDesktopCode);
      desktop.status = 'stopped';
      desktop.lastHeartbeat = undefined;
      desktop.useStatusText = isShutdown ? '已关机' : '重启中';
      this.notifyStatusChange();
    } else {
      this.setManualShutdown(canonicalDesktopCode, false);
      desktop.status = 'connecting';
      desktop.useStatusText = operation === 'awake' ? '唤醒中' : '启动中';
      this.notifyStatusChange();
    }

    try {
      const targetObjType = typeof desktop.objType === 'number' ? desktop.objType : 0;
      const dName = desktop.desktopName || desktop.computerName || desktop.name || canonicalDesktopCode;
      const backupUrl = Array.isArray(desktop.backupurl) && desktop.backupurl.length > 0 ? desktop.backupurl[0] : undefined;

      let message = '';
      if (operation === 'on' || operation === 'awake') {
        // 智能探测：休眠优先发 18 唤醒、关机优先发 1 开机；失败时双向回退互补
        const isSleep = normalizeUseStatusText(desktop.useStatusText) === 'suspended' || operation === 'awake';
        const primaryOp: 'on' | 'awake' = isSleep ? 'awake' : 'on';
        const fallbackOp: 'on' | 'awake' = isSleep ? 'on' : 'awake';

        try {
          message = await client.operateDesktop(requestApiDesktopId, primaryOp, targetObjType, backupUrl);
        } catch (firstErr) {
          if (isSessionExpiredError(firstErr)) throw firstErr;
          const firstErrMsg = errorText(firstErr);
          if (firstErrMsg.includes('已运行') || firstErrMsg.includes('已经处于') || firstErrMsg.includes('已在运行')) {
            message = '云电脑已处于运行可用状态';
          } else {
            try {
              message = await client.operateDesktop(requestApiDesktopId, fallbackOp, targetObjType, backupUrl);
            } catch (secondErr) {
              if (isSessionExpiredError(secondErr)) throw secondErr;
              // 两路信令均失败时，借 connectDesktop 触发官方云端 goingRetry 拉起
              try {
                await client.connectDesktop(desktop.desktopCode || desktop.desktopId, targetObjType);
                message = '云电脑拉起请求已触发，正在建立连接...';
              } catch (connectErr) {
                if (isSessionExpiredError(connectErr)) throw connectErr;
                throw secondErr;
              }
            }
          }
        }
      } else {
        message = await client.operateDesktop(requestApiDesktopId, operation, targetObjType, backupUrl);
      }

      this.logger.addLog('info', message, { account: accountName, desktop: dName });
      const trackTarget: 'on' | 'shutdown' | 'reset' = isShutdown ? 'shutdown' : isReset ? 'reset' : 'on';
      this.powerTracker.trackDesktopStatusAfterPower(accountName, canonicalDesktopCode, trackTarget);
      return message;
    } catch (error) {
      desktop.status = 'stopped';
      desktop.useStatusText = '操作失败';
      this.notifyStatusChange();
      if (isSessionExpiredError(error)) {
        this.markSessionExpired(accountName, errorText(error));
      }
      throw error;
    }
  }

  public async getDesktopDirectUrlByDesktopCode(
    desktopCode: string,
    accountHint?: string,
  ): Promise<{ url: string; desktopCode: string; accountName: string }> {
    const { accountName, desktop } = await this.resolveDesktop(desktopCode, accountHint);
    const client = this.getClient(accountName);
    if (!client || !client.loginInfo) {
      throw new Error(`云电脑所属账号 [${accountName}] 未登录或凭据失效`);
    }
    const code = desktop.desktopCode || '';
    // 纯同源 Cookie 鉴权，严禁在 URL 携带 token
    return { url: `/desktop/${encodeURIComponent(code)}`, desktopCode: code, accountName };
  }

  public updateAccountName(oldName: string, newName: string): void {
    const trimmed = newName.trim();
    if (!trimmed || trimmed === oldName) return;
    if (this.store.accounts.has(trimmed)) throw new Error(`已存在名为 [${trimmed}] 的账号`);

    const acc = this.store.getAccount(oldName);
    if (!acc) throw new Error('未找到该账号');
    const realOldName = acc.name;
    if (realOldName === trimmed) return;

    this.keepaliveService.stopWorkers(realOldName);
    this.watchdogService.stopWatchdogsForAccount(realOldName);

    // 注：expiredNotifiedAccounts / lastAutoReloginAt / reloginInFlight 均以不可变 acc.id 为主键，
    // 重命名后无需搬移键名，彻底避免重登进行中重命名导致锁残留或凭证写丢。
    const { acc: renamed, client } = this.store.rename(realOldName, trimmed);
    this.powerTracker.renameAccount(realOldName, trimmed);

    this.saveToDisk();
    this.notifyStatusChange();
    this.logger.addLog('info', `账号备注名称已修改: ${realOldName} → ${trimmed}`, { account: trimmed });

    if (renamed.loginInfo && client) {
      this.reloadDesktops(trimmed).catch(() => {});
      this.getPointsAndTasks(trimmed)
        .then(() => this.notifyStatusChange())
        .catch(() => {});
    }
  }

  // ---- 云电脑同步 ----

  public async reloadDesktops(accountName: string): Promise<void> {
    const existing = this.reloadDesktopsPromises.get(accountName);
    if (existing) return existing;

    const task = (async () => {
      try {
        await this._doReloadDesktops(accountName);
      } finally {
        this.reloadDesktopsPromises.delete(accountName);
      }
    })();

    this.reloadDesktopsPromises.set(accountName, task);
    return task;
  }
  // ---- 登录凭证管理与重新登录 ----

  /** 加密保存账号登录密码（仅当配置了本地密钥；明文密码不会落盘） */
  private storePassword(accountName: string, password: string): void {
    const acc = this.store.accounts.get(accountName);
    if (!acc || !password) return;
    try {
      const key = getLocalCredentialKey(Config.dataDir);
      acc.passwordEnc = encryptSecret(password, key);
    } catch (e) {
      this.logger.addLog('warn', `本地保存登录密码失败（自动重登将不可用）: ${errorText(e)}`, { account: accountName });
    }
  }

  /** 读取已保存的登录密码用于自动重登；无密码返回空串 */
  private getStoredPassword(accountName: string): string {
    const acc = this.store.accounts.get(accountName);
    if (!acc?.passwordEnc) return '';
    try {
      const key = getLocalCredentialKey(Config.dataDir);
      return decryptSecret(acc.passwordEnc, key);
    } catch {
      return '';
    }
  }

  /** 常见密码登录是否具备自动重登条件（需要已保存密码与稳定 deviceCode） */
  public canAutoRelogin(accountName: string): boolean {
    const acc = this.store.getAccount(accountName);
    return Boolean(acc && acc.passwordEnc);
  }

  /** 获取账号不可变内部状态主键（优先 acc.id，避免重命名造成锁/冷却/去重漂移） */
  private resolveAccountKey(accountName: string): string {
    return this.store.getAccount(accountName)?.id || accountName;
  }

  /** 判断账号是否处于自动重新登录冷却期 */
  private isAutoReloginCoolingDown(accountName: string): boolean {
    const key = this.resolveAccountKey(accountName);
    const lastAt = this.lastAutoReloginAt.get(key) || 0;
    return Date.now() - lastAt < AUTO_RELOGIN_COOLDOWN_MS;
  }

  /**
   * 将新登录凭证热更新到运行态并持久化：
   * 更新 client.loginInfo / acc.loginInfo / state.loginInfo，状态复位为 online，
   * 清除失效去重标记，落盘并重启保活。
   */
  private applyFreshLogin(accountName: string, loginInfo: LoginInfo, source: 'auto' | 'manual'): void {
    const acc = this.store.accounts.get(accountName);
    const state = this.store.states.get(accountName);
    const client = this.getClient(accountName);
    if (!acc || !state) return;

    client.loginInfo = loginInfo;
    acc.loginInfo = loginInfo;
    state.loginInfo = loginInfo;
    if (loginInfo.mobilephone) {
      acc.user = loginInfo.mobilephone;
      state.user = loginInfo.mobilephone;
    }
    state.status = 'online';
    state.lastError = '';
    this.expiredNotifiedAccounts.delete(this.resolveAccountKey(accountName));
    this.expiredNotifiedAccounts.delete(accountName);
    this.saveToDisk(true);
    this.notifyStatusChange();
    this.logger.addLog('success', source === 'auto' ? '登录凭证已自动刷新，正在重启保活' : '账号已重新登录成功，正在重启保活', {
      account: accountName,
    });

    // 重启保活：若账号开启自动保活，重置并同步保活 Worker
    if (acc.autoStart !== false) {
      this.watchdogService.stopWatchdogsForAccount(accountName);
      this.keepaliveService.stopWorkers(accountName);
      void this.reloadDesktops(accountName)
        .then(() => this.getPointsAndTasks(accountName))
        .then(() => this.notifyStatusChange())
        .catch(() => {});
    }
  }

  /**
   * 密码方式登录（自动与手动共用）：获取挑战并提交密码，遇图形验证码/设备未绑定降级为手动。
   * @returns 成功返回 LoginInfo；失败抛出带 needCaptcha/needSms 标记的错误
   */
  private async passwordLogin(accountName: string, user: string, password: string, captchaCode?: string): Promise<LoginInfo> {
    const client = this.getClient(accountName);
    const prevLoginInfo = client.loginInfo;
    const challenge = await client.getChallengeData();
    const loginInfo = await client.login(user, password, challenge, captchaCode);
    if (!loginInfo.bondedDevice) {
      // 回滚半成品未绑定会话，避免失败后内存 client.loginInfo 与 acc.loginInfo 不一致
      client.loginInfo = prevLoginInfo;
      const err = new Error('登录成功但设备未绑定，需要短信验证码') as Error & { needSms?: boolean };
      err.needSms = true;
      throw err;
    }
    return loginInfo;
  }

  /**
   * 自动重新登录（40010 失效后优先走此路径）
   *
   * - 仅在已保存加密密码时可用；
   * - 遇图形验证码(51040/51030/51031)或设备未绑定短信 → 降级为手动重新登录并标记 login_needed；
   * - 成功 → 更新凭证并重启保活；
   * - 5 分钟内不重复自动尝试，避免失效循环轰炸。
   */
  public async autoRelogin(accountName: string): Promise<boolean> {
    const acc = this.store.getAccount(accountName);
    if (!acc) return false;
    const lockKey = acc.id || acc.name;

    const inFlight = this.reloginInFlight.get(lockKey);
    if (inFlight) return inFlight;

    if (this.isAutoReloginCoolingDown(lockKey)) return false;

    const task = (async () => {
      const currentAcc = this.store.getAccount(lockKey);
      if (!currentAcc) return false;
      const currentName = currentAcc.name;
      const password = this.getStoredPassword(currentName);
      if (!password) {
        this.markSessionExpired(currentName, '未保存登录密码，无法自动重新登录，请手动重新登录', { allowAutoRelogin: false });
        return false;
      }
      this.lastAutoReloginAt.set(lockKey, Date.now());
      try {
        this.logger.addLog('info', '检测到登录态失效，正在尝试自动重新登录...', { account: currentName });
        const loginInfo = await this.passwordLogin(currentName, currentAcc.user, password);
        const latestName = this.store.getAccount(lockKey)?.name || currentName;
        this.applyFreshLogin(latestName, loginInfo, 'auto');
        return true;
      } catch (e: any) {
        const latestName = this.store.getAccount(lockKey)?.name || currentName;
        const needCaptcha = Boolean(e?.needCaptcha);
        const needSms = Boolean(e?.needSms);
        const msg = errorText(e);
        if (needCaptcha || needSms) {
          this.logger.addLog('warn', `自动重新登录被阻挡 (${needCaptcha ? '需要图形验证码' : '设备未绑定需短信'}): ${msg}`, {
            account: latestName,
          });
          this.markSessionExpired(latestName, `${msg}，请手动重新登录完成验证`, { allowAutoRelogin: false });
        } else {
          this.logger.addLog('warn', `自动重新登录失败: ${msg}`, { account: latestName });
          this.markSessionExpired(latestName, msg, { allowAutoRelogin: false });
        }
        return false;
      }
    })();

    this.reloginInFlight.set(lockKey, task);
    try {
      return await task;
    } finally {
      if (this.reloginInFlight.get(lockKey) === task) {
        this.reloginInFlight.delete(lockKey);
      }
    }
  }

  /**
   * 手动重新登录（控制台「重新登录」按钮 / 接口调用）
   *
   * 可传入新密码或复用已保存的加密密码；若官方要求图形验证码，可携带 captchaCode 重试。
   * 与 autoRelogin 共享 reloginInFlight 互斥锁（以不可变 acc.id 为 key，循环等待直到真正拿锁），
   * 避免并发互相顶号、重命名死锁或触发风控验证码。
   */
  public async reloginAccount(
    accountName: string,
    options: { password?: string; captchaCode?: string } = {},
  ): Promise<{ ok: boolean; needCaptcha?: boolean; needSms?: boolean; needPassword?: boolean; message: string }> {
    const initialAcc = this.store.getAccount(accountName);
    if (!initialAcc) return { ok: false, message: '账号不存在' };
    const lockKey = initialAcc.id || initialAcc.name;

    while (this.reloginInFlight.has(lockKey)) {
      const existingInFlight = this.reloginInFlight.get(lockKey);
      if (!existingInFlight) break;
      const ok = await existingInFlight.catch(() => false);
      if (ok && !options.password) {
        return { ok: true, message: '重新登录已完成，登录凭证已更新' };
      }
    }

    const acc = this.store.getAccount(lockKey);
    if (!acc) return { ok: false, message: '账号不存在' };
    const currentName = acc.name;

    const password = options.password || this.getStoredPassword(currentName);
    if (!password) {
      return {
        ok: false,
        needPassword: true,
        message: '未提供登录密码，且本地未保存历史密码，请先输入密码',
      };
    }

    let resolveLock!: (ok: boolean) => void;
    const lockPromise = new Promise<boolean>((resolve) => {
      resolveLock = resolve;
    });
    this.reloginInFlight.set(lockKey, lockPromise);

    let succeeded = false;
    try {
      this.logger.addLog('info', '正在手动重新登录...', { account: currentName });
      const loginInfo = await this.passwordLogin(currentName, acc.user, password, options.captchaCode);
      const latestName = this.store.getAccount(lockKey)?.name || currentName;
      // 登录成功：若提供了新密码则更新本地密文
      if (options.password) this.storePassword(latestName, options.password);
      this.applyFreshLogin(latestName, loginInfo, 'manual');
      succeeded = true;
      return { ok: true, message: '重新登录成功，登录凭证已更新' };
    } catch (e: any) {
      const latestName = this.store.getAccount(lockKey)?.name || currentName;
      const needCaptcha = Boolean(e?.needCaptcha);
      const needSms = Boolean(e?.needSms);
      const msg = errorText(e);
      if (needCaptcha) {
        this.logger.addLog('warn', `重新登录需要图形验证码: ${msg}`, { account: latestName });
        return { ok: false, needCaptcha: true, needSms: false, message: msg };
      }
      if (needSms) {
        this.logger.addLog('warn', `重新登录需要短信绑定验证: ${msg}`, { account: latestName });
        return { ok: false, needCaptcha: false, needSms: true, message: msg };
      }
      this.logger.addLog('warn', `重新登录失败: ${msg}`, { account: latestName });
      return { ok: false, needCaptcha: false, needSms: false, message: msg };
    } finally {
      if (this.reloginInFlight.get(lockKey) === lockPromise) {
        this.reloginInFlight.delete(lockKey);
      }
      resolveLock(succeeded);
    }
  }

  /**
   * 标记账号登录态失效（官方接口返回 code=40010）
   *
   * 统一入口：任务执行、积分查询、云电脑列表拉取任一环节发现登录态失效都走这里，
   * 避免各调用点各写一套判断。同一账号仅在首次失效时推送一次 Webhook 告警（含 401/未登录
   * 一类文案型鉴权失败），重新登录成功、列表拉取恢复或删除账号后自动解除去重标记。
   * 注意：本方法只改状态与告警，不主动停止保活 Worker（clink 长连与签名接口无关）。
   */
  public markSessionExpired(accountName: string, reason?: string, options: { allowAutoRelogin?: boolean } = {}): void {
    const acc = this.store.getAccount(accountName);
    const resolvedName = acc?.name || accountName;
    const accountKey = acc?.id || resolvedName;
    const state = this.store.states.get(resolvedName);
    const detail = reason || '当前登录信息已过期，请重新登录（官方 code 40010）';
    const allowAuto = options.allowAutoRelogin !== false;

    let statusChanged = false;
    if (state) {
      statusChanged = state.status !== 'login_needed';
      state.status = 'login_needed';
      state.lastError = detail;
      if (statusChanged) {
        this.logger.addLog('warn', '账号登录态已失效，已跳过今日自动任务，请在控制台重新登录', { account: resolvedName });
        this.notifyStatusChange();
      }
    }

    // 优先尝试自动重新登录：在途去重；未在冷却期内触发一次自动重登；
    // 冷却期内不再静默吞掉，而是仅在状态首次切换时记录日志防刷屏，并继续下发去重 Webhook 告警。
    if (allowAuto && this.canAutoRelogin(resolvedName)) {
      if (this.reloginInFlight.has(accountKey)) {
        return;
      }
      if (!this.isAutoReloginCoolingDown(accountKey)) {
        void this.autoRelogin(resolvedName).catch(() => {});
        return;
      }
      if (statusChanged) {
        this.logger.addLog('warn', '自动重新登录处于 5 分钟冷却期，本次跳过自动重试并转为人工处理', {
          account: resolvedName,
        });
      }
    }

    if (this.webhookUrl && !this.expiredNotifiedAccounts.has(accountKey)) {
      this.expiredNotifiedAccounts.add(accountKey);
      NotifyService.sendNotification(
        this.webhookUrl,
        `天翼云电脑 - [${resolvedName}] 登录态失效告警`,
        `账号: ${resolvedName}\n错误: ${detail}\n状态: 登录凭证已失效或被踢出（官方 code 40010），已跳过今日自动任务。\n请尽快登录 Web 控制台重新登录（或扫码登录）该账号！`,
      ).catch(() => {});
    }
  }

  private async _doReloadDesktops(accountName: string): Promise<void> {
    const acc = this.store.accounts.get(accountName);
    const state = this.store.states.get(accountName);
    const client = this.getClient(accountName);
    if (!acc || !state || !client.loginInfo) return;

    let list: Desktop[] = [];
    try {
      list = await client.getDesktopList();
    } catch (err) {
      const errMsg = errorText(err);
      this.logger.addLog('error', `拉取云电脑列表失败: ${errMsg}`, { account: accountName });

      const isAuthFailure =
        isSessionExpiredError(err) ||
        looksLikeSessionExpired(errMsg) ||
        /\b401\b|未登录|登录过期|凭证已?失效|会话已?过期/i.test(errMsg);
      if (isAuthFailure) {
        // 统一走登录态失效入口：不先覆写为 error，确保已处 login_needed 时去重日志与通知正常工作
        this.markSessionExpired(accountName, errMsg);
      } else {
        state.status = 'error';
        state.lastError = errMsg;
        this.notifyStatusChange();
      }
      return;
    }

    this.expiredNotifiedAccounts.delete(this.resolveAccountKey(accountName));
    this.expiredNotifiedAccounts.delete(accountName);

    // 会话已恢复（重新登录后或早期误标）：复位失效状态，避免徽标长期卡在「需重新登录」
    if (state.status === 'login_needed' && acc.autoStart !== false) {
      state.status = 'online';
      state.lastError = '';
      this.notifyStatusChange();
    }

    if (!list || list.length === 0) {
      this.logger.addLog('warn', '该账号下未找到可用云电脑', { account: accountName });
      state.desktops = [];
      return;
    }

    // 外部开机自愈：实例已恢复运行态时解除本地手动关机锁定
    for (const d of list) {
      const isRunning = normalizeUseStatusText(d.useStatusText) === 'running';
      if (isRunning && (this.isManualShutdown(d.desktopCode) || this.isManualShutdown(d.desktopId))) {
        this.setManualShutdown(d.desktopCode, false);
        this.setManualShutdown(d.desktopId, false);
        this.logger.addLog('info', '检测到实例已在外部开机，自动解除手动关机标记', { account: accountName, desktop: d.desktopName || d.desktopCode });
      }
    }

    const oldDesktopsMap = new Map(state.desktops.map((d) => [d.desktopId, d]));
    state.desktops = list.map((d) => mergeDesktopState(d, oldDesktopsMap.get(d.desktopId)));
    acc.desktops = state.desktops.map(toPersistedDesktop);
    this.saveToDisk();

    if (acc.autoStart === false) {
      this.keepaliveService.stopWorkers(accountName);
      for (const d of state.desktops) d.status = 'stopped';
      return;
    }

    await this.keepaliveService.syncWorkersForAccount(
      accountName,
      client,
      list,
      state.desktops,
      (dId) => this.isManualShutdown(dId),
      (dId) => this.isWebUserActive(dId),
    );
  }

  public async addOrUpdateAccount(config: AccountConfig): Promise<void> {
    const plainPassword = config.password;
    const { name } = this.store.upsert(config);
    // 登录成功后加密保存密码，供 40010 失效时自动重新登录使用（明文不落盘）
    if (plainPassword) this.storePassword(name, plainPassword);
    this.saveToDisk();
    this.notifyStatusChange();

    if (config.loginInfo) {
      // 重新登录成功：清除失效去重标记，保证下次失效仍能告警
      this.expiredNotifiedAccounts.delete(this.resolveAccountKey(name));
      this.expiredNotifiedAccounts.delete(name);
      const isUnbonded = config.loginInfo.bondedDevice === false;
      // 新凭证已生效：未绑定设备置 need_sms，否则复位为 online 并清除 lastError
      const state = this.store.states.get(name);
      if (state) {
        state.status = isUnbonded ? 'need_sms' : 'online';
        state.lastError = '';
      }
      if (!isUnbonded) {
        void (async () => {
          try {
            await this.getPointsAndTasks(name);
          } catch (e) {
            this.logger.addLog('warn', `后台同步提示: ${errorText(e)}`, { account: name });
          } finally {
            this.notifyStatusChange();
          }
        })();
      }
    }
  }

  public removeAccount(name: string): void {
    const accountKey = this.resolveAccountKey(name);
    this.powerTracker.clearForAccount(name);
    this.keepaliveService.stopWorkers(name);
    this.watchdogService.stopWatchdogsForAccount(name);
    this.expiredNotifiedAccounts.delete(accountKey);
    this.expiredNotifiedAccounts.delete(name);
    this.lastAutoReloginAt.delete(accountKey);
    this.lastAutoReloginAt.delete(name);
    this.reloginInFlight.delete(accountKey);
    this.reloginInFlight.delete(name);
    this.reloadDesktopsPromises.delete(name);
    this.store.remove(name);
    this.saveToDisk();
    this.notifyStatusChange();
    this.logger.addLog('info', '账号已移除', { account: name });
  }

  // ---- 任务/积分/兑换代理 ----

  public async manualAiChat(accountName: string): Promise<string> {
    return this.tasksService.runAiChat(accountName);
  }

  public async getPointDetailList(
    accountName: string,
    options: { pageNum?: number; pageSize?: number; msgType?: number } = {},
  ) {
    return this.tasksService.getPointDetailList(accountName, options);
  }

  public async manualRedeem(
    accountName: string,
    prodId?: number,
    costPoints?: number,
    prodType?: string,
    desktopId?: string,
    options: { costPointType?: number; count?: number; mobilephone?: string } = {},
  ): Promise<string> {
    return this.tasksService.redeem(accountName, prodId, costPoints, prodType, desktopId, options);
  }

  public async getAvailableRewards(accountName?: string): Promise<RewardItem[]> {
    return this.tasksService.getAvailableRewards(accountName);
  }

  public async getPointsAndTasks(accountName: string): Promise<PointsSummary> {
    return this.tasksService.getPointsAndTasks(accountName);
  }

  // ---- 配置持久化 ----

  public exportConfigSafe() {
    return this.store.exportConfigSafe();
  }

  public importConfigSafe(data: unknown): { importedAccounts: number } {
    const res = this.store.importConfigSafe(data);
    if (res.webhookUrl !== undefined) this.webhookUrl = res.webhookUrl;
    this.saveToDisk(true);
    this.notifyStatusChange();
    return { importedAccounts: res.importedAccounts };
  }

  public saveToDisk(immediate = false): void {
    this.store.saveToDisk(immediate);
  }

  public loadFromDisk(): void {
    const { autoStartAccountNames } = this.store.loadFromDisk();
    this.logger.addLog('info', `已加载本地配置文件 (${this.store.accounts.size} 个账号)`, {});

    // 每账号错峰 800ms 启动，避免瞬时并发冲击官方接口
    let delayMs = 0;
    for (const name of autoStartAccountNames) {
      const staggerDelay = delayMs;
      delayMs += 800;
      setTimeout(() => {
        this.reloadDesktops(name).catch((err) => {
          this.logger.addLog('warn', `自启动保活同步失败: ${err.message}`, { account: name });
        });
        this.getPointsAndTasks(name)
          .then(() => this.notifyStatusChange())
          .catch(() => {});
      }, staggerDelay);
    }
  }

}
