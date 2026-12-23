/**
 * dshm-backup —— 给 DSHM 加一个「备份/校验/恢复」工具（模型侧名字 `dshm_backup`）。
 *
 * 【为什么是插件而不是一段脚本】端侧没有可用的 shell/子进程（鸿蒙限制创建进程），
 * 备份会话这件事又必须能在应用内部完成：读写 $DSH_HOME、压缩、算 sha256、写恢复说明。
 * 插件跑在 Host 进程里，这些都能用 Node 内置模块做完，且用户只要重启应用就一直在。
 *
 * 【边界，如实写进工具描述】
 *   · 只读 DSHM 数据目录、只写目标目录；「恢复」只解压到独立目录并给出步骤，
 *     不会自动覆盖正在使用的 $DSH_HOME —— 覆盖时机由人决定。
 *   · 默认不含账号凭据（.credentials.yaml）与宿主令牌（host-ready.json），
 *     因为备份产物通常落在用户可下载目录里。
 *   · 不备份工作区里的用户文件（那属于用户自己的目录，不是 DSHM 的数据）。
 *
 * 【安装位置】这个包被复制到 `$DSH_HOME/profiles/ondevice/node_modules/dshm-backup`
 * （与插件页安装的包同一个位置，随核心升级保留），profile 的用户层 patch
 * `$DSH_HOME/cordis.patch.yml` 里有一行 insert 指向它。
 */

import { resolve as resolvePath } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  SCOPE_LABELS,
  createBackup,
  fmtNum,
  listArchives,
  messageOf,
  pruneArchives,
  resolveHome,
  restoreArchive,
  verifyArchive,
} from './backup.js'

/** 插件名（与 package.json / patch 行的 name 一致）。 */
export const name = 'dshm-backup'

/**
 * Cordis 注入：apply 里第一句就是 `ctx.tools.register`，不声明会抛
 * "cannot get property tools without inject"。workingDirectory 走 ctx.get 判空，
 * 不进 inject —— 缺它也只是一路降级到 process.cwd()，不该因此 pending。
 *
 * `commands` 也放进 inject：Web 界面的「手动备份」按钮通过 `/backup` 用户命令
 * 触发同一个备份动作（见 registerCommand）。缺 commands 服务的环境会等它，
 * 不会因此 pending。
 */
export const inject = ['tools', 'commands']

/** 交互式界面用的用户命令名（不带斜杠）。 */
export const COMMAND_NAME = 'dshm-backup'

const DEFAULT_SCOPE = 'data'
const DEFAULT_KEEP = 5
const ACTIONS = ['create', 'list', 'verify', 'restore', 'prune']
const SCOPES = ['sessions', 'data', 'full']

/** 允许通过 profile 行 config 覆盖的部署默认值。 */
function normalizeDefaults(config) {
  const source = config && typeof config === 'object' ? config : {}
  const scope = SCOPES.includes(source.scope) ? source.scope : DEFAULT_SCOPE
  const keepRaw = Number(source.keep)
  const keep = Number.isFinite(keepRaw) && keepRaw >= 1 ? Math.trunc(keepRaw) : DEFAULT_KEEP
  const destination = typeof source.destination === 'string' && source.destination.trim().length > 0
    ? source.destination.trim()
    : undefined
  return { scope, keep, destination }
}

/** 会话当前目录（工作区）；服务不可用时退回进程 cwd。 */
async function resolveCwd(ctx, exec) {
  try {
    const service = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
    if (service && typeof service.ensure === 'function' && exec.agent) {
      const cwd = await service.ensure(exec.agent, exec.signal)
      if (typeof cwd === 'string' && cwd.length > 0) {
        return cwd
      }
    }
  } catch {
    // 工作目录拿不到不是失败理由：退回进程 cwd，行为可预期。
  }
  try {
    return process.cwd()
  } catch {
    return undefined
  }
}

/** 参数里的路径：相对路径按会话工作目录解析。 */
function resolveTarget(raw, cwd) {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text.length === 0) {
    return undefined
  }
  if (text.startsWith('/') || /^[A-Za-z]:[\\/]/.test(text)) {
    return resolvePath(text)
  }
  return cwd ? resolvePath(cwd, text) : resolvePath(text)
}

/** 把一份备份描述成人话（文件名 + 大小 + 时间）。 */
function describeArchive(archive) {
  const sizeKb = Math.max(1, Math.round(archive.sizeBytes / 1024))
  return `${archive.name}（${fmtNum(archive.sizeBytes)} B / 约 ${sizeKb} KB，${archive.createdAt}）`
}

/**
 * 注册 `/backup` 用户命令：让 Web 界面的「手动备份」按钮能直接触发一次
 * create，不经过模型。命令结果文本与模型工具 create 的文本一致；失败时
 * 返回 `kind: 'error'`，由发起的 UI 原样展示。
 */
function registerCommand(ctx, defaults) {
  const commands = ctx.get('commands')
  if (!commands || typeof commands.register !== 'function') {
    return
  }
  commands.register({
    name: COMMAND_NAME,
    description: '手动备份一次 DSHM 数据（会话 + 技能 + 可迁移配置），输出到工作区的 DSHM备份 文件夹。',
    async handler() {
      try {
        const cwd = await resolveCwd(ctx, undefined)
        const result = await runAction({ args: { action: 'create' }, defaults, cwd })
        if (!result.ok) {
          return { kind: 'error', text: result.message }
        }
        return { kind: 'success', text: result.message }
      } catch (error) {
        return { kind: 'error', text: `DSHM 备份失败：${messageOf(error)}` }
      }
    },
  })
}

/** 工具主体：把 action 分派到备份核心，并统一产出模型可读的文本。 */
async function runAction({ args, defaults, cwd }) {
  const action = ACTIONS.includes(args.action) ? args.action : 'create'
  const home = resolveHome()
  const destination = resolveTarget(args.destination, cwd) ?? defaults.destination ?? cwd ?? home

  if (action === 'create') {
    const scope = SCOPES.includes(args.scope) ? args.scope : defaults.scope
    const keepRaw = Number(args.keep)
    const keep = Number.isFinite(keepRaw) && keepRaw >= 1 ? Math.trunc(keepRaw) : defaults.keep
    const result = await createBackup({
      home,
      destination,
      scope,
      label: args.label,
      keep,
      prune: true,
    })
    const name = result.archivePath.split('/').pop()
    const lines = [
      `已生成 DSHM 备份：${name}`,
      `- 位置：${result.archivePath}`,
      `- 范围：${scope}（${SCOPE_LABELS[scope]}）`,
      `- 内容：${fmtNum(result.fileCount)} 个文件 / ${fmtNum(result.bytes)} B（归档 ${fmtNum(result.sizeBytes)} B）`,
      `- SHA-256：${result.sha256}`,
      `- 说明：${result.notePath}`,
    ]
    if (result.missing.length > 0) {
      lines.push(`- 跳过（源不存在）：${result.missing.join('、')}`)
    }
    if (result.pruned.length > 0) {
      lines.push(`- 按保留策略清理了 ${result.pruned.length} 份旧备份`)
    }
    lines.push('恢复步骤见归档内 RESTORE.md 或旁边的说明文件；本工具不会自动覆盖现有数据。')
    return {
      ok: true,
      action,
      message: lines.join('\n'),
      archive: result.archivePath,
      note: result.notePath,
      sha256: result.sha256,
      sizeBytes: result.sizeBytes,
      fileCount: result.fileCount,
      bytes: result.bytes,
      scope,
      removed: result.pruned,
    }
  }

  if (action === 'list') {
    const archives = await listArchives(destination)
    if (archives.length === 0) {
      return {
        ok: true,
        action,
        message: `目录里还没有 dshm-backup 生成过的备份：${destination}`,
        backups: [],
      }
    }
    const lines = [`在 ${destination} 找到 ${archives.length} 份备份：`]
    for (const archive of archives) {
      lines.push(`- ${describeArchive(archive)}`)
    }
    return {
      ok: true,
      action,
      message: lines.join('\n'),
      backups: archives.map(archive => ({ path: archive.path, sizeBytes: archive.sizeBytes, createdAt: archive.createdAt })),
    }
  }

  if (action === 'prune') {
    const keepRaw = Number(args.keep)
    const keep = Number.isFinite(keepRaw) && keepRaw >= 1 ? Math.trunc(keepRaw) : defaults.keep
    const removed = await pruneArchives(destination, keep)
    return {
      ok: true,
      action,
      message: removed.length === 0
        ? `没有需要清理的备份（保留 ${keep} 份）：${destination}`
        : `已清理 ${removed.length} 份旧备份（保留 ${keep} 份）：\n${removed.map(path => `- ${path}`).join('\n')}`,
      removed,
    }
  }

  // verify / restore 都需要一份具体归档：没给路径就取目标目录里最新的那份。
  const explicit = resolveTarget(args.archive, cwd)
  let archivePath = explicit
  if (!archivePath) {
    const latest = (await listArchives(destination))[0]
    if (!latest) {
      throw new Error(`没有指定 archive，且目录里没有可用的备份：${destination}`)
    }
    archivePath = latest.path
  }

  if (action === 'verify') {
    const result = await verifyArchive({ archive: archivePath, destination })
    const lines = [
      result.ok ? '备份校验通过：文件完整、逐文件 sha256 一致。' : '备份校验未通过：归档内容与清单不一致。',
      `- 归档：${archivePath}`,
      `- 生成时间：${result.createdAt ?? '未知'}；范围：${result.scope ?? '未知'}；文件数：${result.fileCount}`,
      `- SHA-256：${result.sha256}`,
    ]
    if (result.missing.length > 0) {
      lines.push(`- 缺失文件（${result.missing.length}）：${result.missing.slice(0, 10).join('、')}${result.missing.length > 10 ? '…' : ''}`)
    }
    if (result.mismatched.length > 0) {
      lines.push(`- 校验不一致（${result.mismatched.length}）：${result.mismatched.slice(0, 10).map(item => item.path).join('、')}${result.mismatched.length > 10 ? '…' : ''}`)
    }
    return {
      ok: result.ok,
      action,
      message: lines.join('\n'),
      archive: archivePath,
      sha256: result.sha256,
      sizeBytes: result.sizeBytes,
      fileCount: result.fileCount,
      verify: {
        ok: result.ok,
        checked: result.fileCount,
        missing: result.missing,
        mismatched: result.mismatched.map(item => item.path),
      },
    }
  }

  // restore
  const restored = await restoreArchive({ archive: archivePath, target: resolveTarget(args.target, cwd), destination })
  const lines = [
    `已把备份解压到独立目录（未改动正在使用的 DSHM 数据）：${restored.target}`,
    `- 归档：${archivePath}（校验通过，${restored.fileCount} 个文件）`,
    '- 恢复方式：退出 DSHM 应用 → 先把现有 sessions 等目录改名留底 → 把该目录内容覆盖回 $DSH_HOME → 重开应用。',
    '- 归档内 RESTORE.md 有同样的步骤说明。',
  ]
  return {
    ok: true,
    action,
    message: lines.join('\n'),
    archive: archivePath,
    restoreDir: restored.target,
    fileCount: restored.fileCount,
    sha256: restored.sha256,
  }
}

/**
 * 注册 `dshm_backup` 工具。
 * @param ctx - 带 tools 服务的插件上下文
 * @param config - profile 行里的部署配置（scope/keep/destination，均可选）
 */
export function apply(ctx, config) {
  const defaults = normalizeDefaults(config)

  try {
    registerCommand(ctx, defaults)
  } catch (error) {
    // 命令注册失败不该拖垮模型工具；工具仍可用。
    ctx.logger.warn(`dshm-backup: /${COMMAND_NAME} 命令注册失败：${messageOf(error)}`)
  }

  ctx.tools.register(defineTool({
    name: 'dshm_backup',
    description:
      '备份 / 校验 / 恢复 DSHM 自身的数据（会话、技能、可迁移配置）。'
      + ' create 产出一个带逐文件 sha256 的 tar.gz 和一份中文说明；list 看已有备份；'
      + ' verify 核对归档完整性；restore 只解压到独立目录并给出步骤（绝不自动覆盖现有数据），'
      + ' prune 按保留份数清理旧备份。'
      + ' 备份不含账号凭据与宿主令牌，也不含工作区里的用户文件。'
      + ' 用户说「备份一下」「导出一份会话」「恢复上次备份」时用它，不要手工拼 tar 命令。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [...ACTIONS],
        description: 'create（新建备份）| list（列出备份）| verify（校验归档）| restore（解压到独立目录）| prune（清理旧备份）',
      },
      scope: {
        type: 'string',
        enum: [...SCOPES],
        description: 'create 的范围：sessions 仅会话；data 会话+技能+配置（默认）；full 再加 storages 与语音转写数据',
      },
      destination: {
        type: 'string',
        description: '备份输出目录，默认工作区下的 DSHM备份 文件夹；相对路径按工作区解析',
      },
      archive: {
        type: 'string',
        description: 'verify / restore 的归档路径；省略时取 destination 里最新的一份',
      },
      target: {
        type: 'string',
        description: 'restore 的解压目标目录，默认 destination 下的 dshm-restore-<时间戳>',
      },
      label: {
        type: 'string',
        description: '文件名后缀，例如 before-upgrade（只保留 ASCII 字母数字与 ._-）',
      },
      keep: {
        type: 'integer',
        description: '保留份数（create 成功后 / prune 时生效），默认 5',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          message: { type: 'string', required: true },
          archive: { type: 'string' },
          note: { type: 'string' },
          sha256: { type: 'string' },
          sizeBytes: { type: 'integer' },
          fileCount: { type: 'integer' },
          bytes: { type: 'integer' },
          scope: { type: 'string' },
          restoreDir: { type: 'string' },
          removed: { type: 'array', items: { type: 'string' } },
          backups: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                sizeBytes: { type: 'integer', required: true },
                createdAt: { type: 'string', required: true },
              },
            },
          },
          verify: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean', required: true },
              checked: { type: 'integer', required: true },
              missing: { type: 'array', required: true, items: { type: 'string' } },
              mismatched: { type: 'array', required: true, items: { type: 'string' } },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    timeoutMs: 240000,
    presentCall: args => ({ card: 'generic', title: `DSHM 备份：${args.action}`, kind: 'other', rawInput: args }),
    async execute(args, exec) {
      try {
        const cwd = await resolveCwd(ctx, exec)
        return await runAction({ args, defaults, cwd })
      } catch (error) {
        // 工具失败要让模型看见可行动的原始原因，不要吞成一句「失败了」。
        throw new Error(`DSHM 备份操作失败：${messageOf(error)}`)
      }
    },
  }))
}
