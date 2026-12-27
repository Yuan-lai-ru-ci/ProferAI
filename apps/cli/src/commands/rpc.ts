/**
 * `profer rpc` —— 双向 JSONL 的本地可编程入口（B3 · T09）。
 *
 * 用法：
 *   profer rpc --config-dir DIR
 *
 * 协议：stdin/stdout 一行一条 JSON 记录，UTF-8。首帧 `hello` 协商版本与能力；
 * 之后是命令（带 id）与服务端推送的 `event` 通知。stdout 只放协议记录，
 * 诊断一律走 stderr。输入 EOF 触发关闭，关闭会等在飞 run 收尾再退出。
 *
 * 设计约束（计划书 §3）：
 * - 宿主在命令 run 内用字面量动态 import（打包工具能静态识别；不拖慢其它命令启动）。
 * - 显式 --config-dir 必填：绝不隐式占用桌面默认配置目录。
 * - 只暴露声明的公共入口；不暴露内部实例，不提供任意方法调度（命令是白名单）。
 * - 命令关联 ID（帧 id）与业务去重 ID（runs.start 的 requestId）分开。
 * - 取消精确到 runId；旧取消不能停止新一轮。
 * - 慢读背压：stdout 满时等 drain 再继续，不无界缓冲。
 */

import { strFlag } from '../args'
import { EXIT_ERROR, EXIT_OK, UsageError, errorLine } from '../output'
import { register } from '../registry'
import { openLocalApp } from '../programmatic-config'
import { createRpcSession } from '../rpc-session'
import { wireOf, type RpcFrame } from '../rpc-frames'

/**
 * 协议写出器：一行一条记录；stdout 满（write 返回 false）时等 drain 再返回。
 *
 * 返回的 Promise 是背压信号：`RpcSession` 在推事件前 await 它，因此慢读不会
 * 让事件在内存里无界堆积。
 */
function createStdoutWriter(): (frame: RpcFrame) => Promise<void> {
  const stdout = process.stdout
  return (frame: RpcFrame) => {
    const chunk = JSON.stringify(wireOf(frame)) + '\n'
    if (stdout.write(chunk)) return Promise.resolve()
    // 慢读：等 stdout 排空（或流关闭，避免悬挂）。
    return new Promise<void>((resolve) => {
      const done = () => {
        stdout.off('drain', done)
        stdout.off('close', done)
        stdout.off('error', done)
        resolve()
      }
      stdout.once('drain', done)
      stdout.once('close', done)
      stdout.once('error', done)
    })
  }
}

register({
  name: 'rpc',
  summary: '双向 JSONL 的本地可编程入口（stdin/stdout，需 --config-dir）',
  usage: 'rpc --config-dir DIR',
  async run({ args, pathOpts }) {
    if (args.flags.help === true || args.positionals[0] === '-h') {
      process.stderr.write('用法: profer rpc --config-dir DIR\n')
      return EXIT_OK
    }
    if (args.positionals.length > 0) throw new UsageError('profer rpc 不接受位置参数')
    const configDir = pathOpts.configDir ?? strFlag(args.flags, 'config-dir')
    if (!configDir) throw new UsageError('profer rpc 需要显式 --config-dir DIR（不隐式使用桌面默认配置目录）')

    const session = createRpcSession(
      {
        configDir,
        onHandshakeTimeout: () => process.stdin.destroy(),
        openHost: (dir, options) => openLocalApp(dir, options.interactive),
        diagnose: (line) => process.stderr.write(`${line}\n`),
      },
      createStdoutWriter(),
    )

    // 诊断统一走 stderr：console 重定向由 B2 在入口统一处理；这里只保证协议记录不混日志。
    session.begin()

    const stdin = process.stdin
    try {
      for await (const chunk of stdin as AsyncIterable<Uint8Array | string>) {
        await session.feed(chunk)
        if (session.isClosed) break
      }
    } catch (error) {
      errorLine(error instanceof Error ? error.message : String(error))
      await session.end()
      return EXIT_ERROR
    }
    await session.end()
    // 关闭失败（close 报错）：非零退出，不先报成功。
    if (session.shutdownFailed) {
      errorLine(session.shutdownError ?? '关闭宿主失败')
      return EXIT_ERROR
    }
    return EXIT_OK
  },
})
