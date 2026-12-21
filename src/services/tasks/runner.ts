import { CtYunClient } from '../../ctyun/client.js';
import { isSessionExpiredError } from '../../ctyun/errors.js';
import { errorText } from '../../infra/http.js';
import { AiChatTask } from './ai-chat.js';
import { PointsTask, TASK_STATUS, type PointsSummary } from './points.js';
import type { TaskConfig } from '../../config.js';

/**
 * 每日任务统一调度执行器
 *
 * 官方桌面积分任务为「完成即自动到账」(taskList 中 status 直接置 2)，
 * 无手动领取环节 (桌面积分中心 0 引用 receivePointsV2)，故本执行器仅负责：
 * 1. 与 AI 助手对话 (纯 HTTP，03:00~06:00 随机错峰)
 * 2. 挂机与活跃由常驻静默保活 Worker 自动跑满
 */
export class TaskRunner {
  /**
   * 顺序执行今日任务（领取奖励 + AI 对话）
   */
  public static async executeDailyTasks(
    client: CtYunClient,
    taskConfig?: TaskConfig,
    options: { govEdition?: boolean } = {},
  ): Promise<{ success: boolean; message: string }> {
    const results: string[] = [];
    const isGovEdition = options.govEdition === true;

    // 预查询失败不阻断执行：降级为「状态未知」照常尝试 AI 对话
    let taskSummary: PointsSummary | null = null;
    try {
      taskSummary = await PointsTask.getPointsAndTasks(client);
    } catch (e) {
      // 登录态失效：直接终止，不再空跑后续任务（否则会产生 0 积分、0 任务的假结果）
      if (isSessionExpiredError(e)) throw e;
      results.push(`任务状态预查询失败: ${errorText(e)}`);
    }

    // 执行 AI 对话交互任务 (+100积分)
    const chatTask = taskSummary?.tasks.find((t) => t.type === 'chat');
    const isChatCompleted = !!chatTask && chatTask.status === TASK_STATUS.DONE;
    let chatFailed = false;

    if (isChatCompleted) {
      results.push('今日已完成 AI 对话 (+100积分)，无需重复执行');
    } else if (!taskConfig || taskConfig.aiChat !== false) {
      // 公众版不自动执行每日 AI 对话任务；仅政企版正常执行（手动触发不受此限制）
      if (!isGovEdition) {
        results.push('AI 对话: 公众版不自动执行每日 AI 对话任务');
      } else {
        chatFailed = true;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            const chatRes = await AiChatTask.execute(client);
            if (chatRes.success) {
              results.push(chatRes.message);
              chatFailed = false;
              break;
            }
            if (attempt === 3) {
              results.push(chatRes.message);
            } else {
              await new Promise((r) => setTimeout(r, 2000));
            }
          } catch (e) {
            // 登录态失效：重试无意义，立即上抛
            if (isSessionExpiredError(e)) throw e;
            const msg = errorText(e);
            if (attempt === 3) {
              results.push(`AI 对话异常: ${msg}`);
            } else {
              await new Promise((r) => setTimeout(r, 2000));
            }
          }
        }
      }
    } else {
      results.push('AI 对话: 已按配置跳过');
    }

    // 汇总执行后最新积分
    let finalGeneralPoints = 0;
    let todayEarnedPoints = 0;
    try {
      const finalSummary = await PointsTask.getPointsAndTasks(client);
      finalGeneralPoints = finalSummary.generalPoints;
      // 今日已获积分 = 所有已领取(status=2)任务奖励之和
      todayEarnedPoints = finalSummary.tasks.reduce((sum, t) => {
        return sum + (t.status === TASK_STATUS.DONE ? t.rewardPoints : 0);
      }, 0);
    } catch (e) {
      if (isSessionExpiredError(e)) throw e;
      results.push(`积分汇总查询失败: ${errorText(e)}`);
    }

    const fullMessage = results.join('；');
    return {
      success: !chatFailed,
      message: `${fullMessage} (今日任务已获 ${todayEarnedPoints} 积分，总可用 ${finalGeneralPoints} 积分)`,
    };
  }

}
