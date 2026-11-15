/**
 * 天翼云电脑统一错误定义
 *
 * 官方接口在「登录态失效」时返回 HTTP 200 + body `{ code: 40010, msg: "当前登录信息已过期，请重新登录" }`，
 * 而旧代码只判断 HTTP 状态码，导致 40010 被静默吞掉（积分任务显示 0 积分 0 任务、CAS Ticket 失败后空转重试）。
 * 此处集中定义该错误，供 client / 任务 / 调度器 / 路由统一识别。
 */

/** 官方「登录态失效」业务码（HTTP 状态仍为 200） */
export const SESSION_EXPIRED_CODE = 40010;

/** 体感文案兜底，官方未返回 msg 时使用 */
const DEFAULT_EXPIRED_MSG = '当前登录信息已过期，请重新登录';

/**
 * 登录凭证失效错误
 *
 * 触发条件：接口返回 code=40010。该码表示 (secretKey, deviceCode) 会话在服务端已不存在，
 * 通常由「官方侧重新登录挤占设备位」「安全中心移除设备」等事件导致，本地无法自愈，只能重新登录。
 */
export class CtYunSessionExpiredError extends Error {
  /** 官方业务码 */
  public readonly code: number;
  /** 官方原始 msg */
  public readonly apiMessage: string;

  constructor(apiMessage?: string, apiCode?: number) {
    const msg = (apiMessage && apiMessage.trim()) || DEFAULT_EXPIRED_MSG;
    super(`${msg}（登录态失效 code ${apiCode ?? SESSION_EXPIRED_CODE}，请在控制台重新登录该账号）`);
    this.name = 'CtYunSessionExpiredError';
    this.code = apiCode ?? SESSION_EXPIRED_CODE;
    this.apiMessage = msg;
  }
}

/** 判断任意异常是否为登录态失效 */
export function isSessionExpiredError(e: unknown): boolean {
  if (!e) return false;
  if (e instanceof CtYunSessionExpiredError) return true;
  const name = (e as { name?: string })?.name;
  if (name === 'CtYunSessionExpiredError') return true;
  const code = (e as { code?: unknown })?.code;
  return typeof code === 'number' && code === SESSION_EXPIRED_CODE;
}

/** 判断接口响应体是否为登录态失效（HTTP 已成功但业务码为 40010） */
export function isSessionExpiredBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const code = (body as { code?: unknown }).code;
  return Number(code) === SESSION_EXPIRED_CODE;
}

/** 判断任意可疑 value 是否可确定为登录态失效（含异常 / 响应体 / 错误文案） */
export function looksLikeSessionExpired(value: unknown): boolean {
  if (isSessionExpiredError(value)) return true;
  if (isSessionExpiredBody(value)) return true;
  if (typeof value === 'string') {
    // 40010 加词边界，避免把 140010、订单号/手机号里的子串误判成登录态失效
    return /登录信息已过期|登录已过期|请重新登录|\b40010\b/.test(value);
  }
  return false;
}