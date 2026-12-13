/**
 * 日志目录解析。
 *
 * 从 server.js 抽出来的原因：LOG_DIR 的语义是「所有运行数据都写这里」，
 * 测试用临时目录隔离、部署挂持久盘，靠的都是它。但日志落盘那一块曾经自己
 * `join(__dirname, 'logs')`，于是仓库内的 logs/ 会被继续写入 —— 配置了 LOG_DIR
 * 也没用，隔离测试还会污染工作区。
 *
 * 现在只留一个根：LOG_DIR 给什么就用什么，语音日志、音频、VAD 日志都挂在它下面。
 */
import { join, resolve } from 'path';

/**
 * @param {{ env?: object, appDir: string }} opts appDir 是项目根（server.js 所在目录）
 */
export function resolveLogPaths({ env = process.env, appDir }) {
  const root = env && env.LOG_DIR ? resolve(env.LOG_DIR) : join(appDir, 'logs');
  return {
    root,
    // logs/<YYYY-MM-DD>/<runId>.json
    audioDir: join(root, 'audio'),
    // 实时 ASR 的事件流水
    wsAsrDir: join(root, 'ws-asr'),
    vadServiceLog: join(root, 'vad-service.log')
  };
}
