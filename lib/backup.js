/**
 * dshm-backup 的备份核心：不与 Cordis 耦合，方便单独调用/测试。
 *
 * 设计口径（为什么这样做）：
 *   · 只读源数据、只写目标目录：备份永远不改 $DSH_HOME，恢复只解压到独立目录，
 *     由人决定何时覆盖回 DSHM —— 插件不做「自动恢复」，避免半途覆盖把现有数据弄坏。
 *   · 归档根目录与 $DSH_HOME 同构（sessions/、skills/、profiles/…），所以恢复就是
 *     解压到 $DSH_HOME，不需要额外的映射脚本。
 *   · 归档里带 manifest（逐文件 sha256）与 RESTORE.md（人看的恢复说明），
 *     所以半年后拿到这个包也知道里面是什么、怎么恢复、有没有被改过。
 *   · 默认排除账号凭据（.credentials.yaml）与宿主令牌（host-ready.json）：
 *     备份产物会落在用户可下载目录，里面不该有能直接登录/接管会话的秘密。
 *   · 复用核心树里随包的 `tar`（纯 JS，无原生模块）：端侧 --jitless 且不能建进程，
 *     自己写 tar 格式没必要冒这个风险。
 */

import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
// 随包携带的 tar 7.5.23（原 dist/esm/index.min.js，仅依赖 Node 内置模块）：
// 端侧没有 npm 安装通道可以指望，「零外部依赖」比「少复制一个文件」重要。
import { create as tarCreate, extract as tarExtract, list as tarList } from './vendor/tar.min.js'

/** 归档格式标识；读到别的值就拒绝恢复（避免把不相干的 tar.gz 当备份解）。 */
export const FORMAT = 'dshm-backup'
/** 归档格式版本；不兼容的改动递增。 */
export const FORMAT_VERSION = 1
/** 归档内清单文件名。 */
export const MANIFEST_NAME = 'dshm-backup.manifest.json'
/** 归档内恢复说明文件名。 */
export const RESTORE_NAME = 'RESTORE.md'
/** 备份文件名前缀，清理策略据此识别「自己的」文件。 */
export const ARCHIVE_PREFIX = 'dshm-backup-'

/** 备份范围：每个范围给出相对 $DSH_HOME 的条目（文件或目录）。 */
const SCOPE_ENTRIES = {
  sessions: [
    'sessions',
  ],
  data: [
    'sessions',
    'skills',
    'storages/workspace.json',
    'profiles/ondevice/package.json',
    'profiles/ondevice/cordis.yml',
    'profiles/ondevice/cordis.patch.yml',
    'profiles/ondevice/.dshm-deferred-bundles.json',
    'card-state.json',
    'card-usage.jsonl',
    'task-state.json',
    'workload.json',
    'app-lifecycle.json',
    '.anonymous-user-id',
  ],
  full: [
    'sessions',
    'skills',
    'storages',
    'speech-to-text',
    'profiles/ondevice/package.json',
    'profiles/ondevice/cordis.yml',
    'profiles/ondevice/cordis.patch.yml',
    'profiles/ondevice/.dshm-deferred-bundles.json',
    'card-state.json',
    'card-usage.jsonl',
    'task-state.json',
    'workload.json',
    'app-lifecycle.json',
    '.anonymous-user-id',
  ],
}

/** 范围的人话说明（进工具结果与 RESTORE.md）。 */
export const SCOPE_LABELS = {
  sessions: '仅会话（最小、最常用）',
  data: '会话 + 技能 + 可迁移配置（默认，不含凭据）',
  full: '上述全部 + storages/ 与语音转写数据（仍不含凭据与缓存）',
}

/** 这些文件名/相对路径永远不进备份（凭据、令牌、缓存、锁、日志）。 */
const EXCLUDED_NAMES = new Set([
  '.credentials.yaml',
  'host-ready.json',
  'dshm-boot-rescue.log',
  'session.lock',
  'node_modules',
  'install-queue',
  'open-link',
])

/** 这些相对路径前缀整棵排除（派生缓存）。 */
const EXCLUDED_PREFIXES = [
  'storages/session_projcache',
]

/** 文件名前缀排除（宿主解析缓存，几 MB 且可重建）。 */
const EXCLUDED_FILE_PREFIXES = [
  'resolve-cache-',
]

/** 备份里永远存在的说明项（不来自源数据）。 */
const GENERATED_NAMES = new Set([MANIFEST_NAME, RESTORE_NAME])

/**
 * 递归删除，自己实现：端侧 `fs.rm({recursive:true})` 在解压失败（残留 fd）后
 * 会静默删不干净，留下一棵子树（实测：verify 的临时目录只剩 sessions/）。
 * 自底向上 unlink + rmdir 更好判断，失败了也只告警，不影响主流程结果。
 */
export async function removeTree(target) {
  let info
  try {
    info = await lstat(target)
  } catch {
    return
  }
  if (info.isDirectory()) {
    let names = []
    try {
      names = await readdir(target)
    } catch {
      names = []
    }
    for (const name of names) {
      await removeTree(join(target, name))
    }
    try {
      await rmdir(target)
    } catch {
      // 删不掉就留着：清理失败不该把一次成功的备份改判成失败。
    }
    return
  }
  try {
    await unlink(target)
  } catch {
    // 同上。
  }
}

/** 千分位数字：不依赖 Intl（端侧可能是 small-icu 构建，toLocaleString 不可靠）。 */
export function fmtNum(value) {
  const text = String(Math.trunc(Number(value) || 0))
  return text.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** 把异常收敛成一行可读文本。 */
export function messageOf(error) {
  if (error === null || error === undefined) {
    return '未知错误'
  }
  if (typeof error === 'string') {
    return error
  }
  if (typeof error.message === 'string' && error.message.length > 0) {
    return error.message
  }
  try {
    return String(error)
  } catch {
    return '未知错误'
  }
}

/** 取 DSHM 数据目录；两个环境变量都试，都没有就给出可行动的报错。 */
export function resolveHome(env = process.env) {
  const raw = String(env.DSHM_HOME ?? env.DSH_HOME ?? '').trim()
  if (raw.length === 0) {
    throw new Error('找不到 DSHM 数据目录：DSHM_HOME 未设置（宿主未按预期拉起？）')
  }
  return resolve(raw)
}

/** 时间戳：本地时区的 YYYYMMDD-HHmmss，用于文件名与排序。 */
export function stampOf(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** 文件名里只保留 ASCII 字母数字与 . _ -，其余压成 '-'，防止路径穿越与怪字符。 */
export function sanitizeLabel(label) {
  const text = String(label ?? '').trim()
  if (text.length === 0) {
    return ''
  }
  const cleaned = text.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40)
  return cleaned
}

/** 某条相对路径是否被排除（目录名/文件名/前缀三类规则）。 */
export function isExcluded(relPath) {
  const normalized = relPath.split(sep).join('/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  if (EXCLUDED_NAMES.has(base)) {
    return true
  }
  for (const prefix of EXCLUDED_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return true
    }
  }
  for (const prefix of EXCLUDED_FILE_PREFIXES) {
    if (base.startsWith(prefix)) {
      return true
    }
  }
  return false
}

/** 流式计算文件 sha256（会话文件可能不小，不整读进内存）。 */
export async function sha256File(filename) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filename)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

/** 归档文件本身的大小与 sha256。 */
export async function archiveDigest(filename) {
  const info = await stat(filename)
  return { sizeBytes: info.size, sha256: await sha256File(filename) }
}

/**
 * 递归遍历一棵目录树，返回相对 root 的文件清单（不跟随符号链接，跳过排除项）。
 * @returns {Promise<{ path: string, size: number, mtimeMs: number }[]>}
 */
export async function walkFiles(root, relDir = '') {
  const out = []
  const absDir = relDir.length === 0 ? root : join(root, relDir)
  let entries
  try {
    entries = await readdir(absDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`
    if (isExcluded(rel)) {
      continue
    }
    const abs = join(root, rel)
    if (entry.isDirectory()) {
      out.push(...await walkFiles(root, rel))
      continue
    }
    if (!entry.isFile()) {
      // 符号链接/设备等：备份不跟随，记录也没意义（端侧会话目录里不存在）。
      continue
    }
    const info = await lstat(abs)
    out.push({ path: rel, size: info.size, mtimeMs: info.mtimeMs })
  }
  return out
}

/**
 * 把源目录里的一个条目复制进暂存目录（文件或整棵目录），沿路应用排除规则。
 * @returns 是否真的复制了（源不存在时为 false）。
 */
async function copyEntry(home, rel, stage) {
  if (isExcluded(rel)) {
    return false
  }
  const src = join(home, rel)
  let info
  try {
    info = await lstat(src)
  } catch {
    return false
  }
  const dest = join(stage, rel)
  if (info.isDirectory()) {
    await mkdir(dest, { recursive: true })
    const names = await readdir(src)
    for (const name of names.sort()) {
      await copyEntry(home, `${rel}/${name}`, stage)
    }
    return true
  }
  if (info.isFile()) {
    await mkdir(dirname(dest), { recursive: true })
    // 不用 fs.copyFile：libuv 的 copyfile 会 fchmod 目标（照抄源文件模式），
    // 而鸿蒙沙箱里 fchmod 实测 EPERM（核心的 dshm-fs-write-nonchmod 就是为这事存在的）。
    // 用流复制：只 open/write，不 chmod。
    await pipeline(createReadStream(src), createWriteStream(dest, { mode: 0o644 }))
    return true
  }
  return false
}

/**
 * 读当前核心版本（只用于写进清单，读不到就留 null）。
 * 核心树与 home 是兄弟目录：`<dsh>/home` 与 `<dsh>/cores/<version>/`，
 * 版本号在核心根的 `dshm-core.json` 里。取目录名最大的一棵（版本号排序够用）。
 */
async function readCoreVersion(home) {
  try {
    const coresRoot = join(dirname(home), 'cores')
    const names = (await readdir(coresRoot)).sort()
    const latest = names[names.length - 1]
    if (!latest) {
      return null
    }
    const manifest = JSON.parse(await readFile(join(coresRoot, latest, 'dshm-core.json'), 'utf8'))
    return typeof manifest?.coreVersion === 'string' ? manifest.coreVersion : null
  } catch {
    return null
  }
}

/** 生成人看的恢复说明（写进归档根目录）。 */
function renderRestoreDoc(manifest) {
  const lines = []
  lines.push('# DSHM 备份恢复说明')
  lines.push('')
  lines.push(`- 生成时间：${manifest.createdAt}`)
  lines.push(`- 备份范围：\`${manifest.scope}\`（${SCOPE_LABELS[manifest.scope] ?? manifest.scope}）`)
  lines.push(`- 文件数：${manifest.totals.files}，解压后 ${manifest.totals.bytes} 字节`)
  lines.push(`- 源数据目录：\`${manifest.device.home}\``)
  if (manifest.device.coreVersion) {
    lines.push(`- 生成时核心版本：\`${manifest.device.coreVersion}\``)
  }
  lines.push('')
  lines.push('## 归档结构')
  lines.push('')
  lines.push('归档根目录与 DSHM 数据目录（$DSH_HOME）同构，例如 `sessions/`、`skills/`、`profiles/ondevice/`。')
  lines.push('')
  lines.push('## 恢复步骤')
  lines.push('')
  lines.push('> 先退出 DSHM 应用，确保没有会话正在写入；再操作文件。')
  lines.push('')
  lines.push('1. 留底现有数据：把 `$DSH_HOME/sessions` 改名为 `sessions.before-restore`（其它目录同理）。')
  lines.push('2. 校验归档：`sha256sum <备份文件>`，与备份旁边的 `.md` 说明里的值一致再继续。')
  lines.push('3. 解压到 DSH 数据目录：`tar -xzf <备份文件> -C "$DSH_HOME"`。')
  lines.push('4. 重新打开 DSHM，会话列表与配置应恢复。')
  lines.push('')
  lines.push('## 注意')
  lines.push('')
  lines.push('- 备份**不含**账号凭据（`.credentials.yaml`）与宿主令牌（`host-ready.json`），恢复后可能需要重新登录。')
  lines.push('- 备份不含宿主解析缓存（`resolve-cache-*.json`）与派生缓存，这些会自行重建。')
  lines.push('- 归档内 `dshm-backup.manifest.json` 是逐文件 sha256 清单，可用 `dshm_backup` 工具的 `verify` 动作核对。')
  lines.push('')
  return `${lines.join('\n')}\n`
}

/** 备份目录下的清单：只认自己的命名规则，按时间从新到旧。 */
export async function listArchives(dest) {
  let names
  try {
    names = await readdir(dest)
  } catch {
    return []
  }
  const pattern = new RegExp(`^${ARCHIVE_PREFIX}\\d{8}-\\d{6}(-[^/]+)?\\.tar\\.gz$`)
  const archives = []
  for (const name of names) {
    if (!pattern.test(name)) {
      continue
    }
    const full = join(dest, name)
    try {
      const info = await stat(full)
      if (!info.isFile()) {
        continue
      }
      archives.push({ path: full, name, sizeBytes: info.size, createdAt: new Date(info.mtimeMs).toISOString(), mtimeMs: info.mtimeMs })
    } catch {
      // 读不到就跳过：列清单不该因为一个坏文件失败。
    }
  }
  archives.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return archives
}

/** 按保留数量删旧备份（连同说明 .md）。返回被删的路径。 */
export async function pruneArchives(dest, keep) {
  const limit = Number.isFinite(keep) ? Math.max(1, Math.trunc(keep)) : 5
  const archives = await listArchives(dest)
  const removed = []
  for (const archive of archives.slice(limit)) {
    const note = archive.path.replace(/\.tar\.gz$/, '.md')
    await removeTree(archive.path)
    await removeTree(note)
    removed.push(archive.path)
  }
  return removed
}

/**
 * 创建一个备份归档。
 * @param {object} options
 * @param {string} options.home - DSHM 数据目录
 * @param {string} options.destination - 归档输出目录
 * @param {'sessions'|'data'|'full'} options.scope - 备份范围
 * @param {string} [options.label] - 文件名后缀，便于人辨认
 * @param {number} [options.keep] - 保留份数（只影响自动清理）
 * @param {boolean} [options.prune] - 是否在成功后清理旧备份，默认 true
 */
export async function createBackup(options) {
  const home = resolve(options.home)
  const destination = resolve(options.destination)
  const scope = options.scope
  const entries = SCOPE_ENTRIES[scope]
  if (entries === undefined) {
    throw new Error(`未知的备份范围：${String(scope)}（可选 sessions / data / full）`)
  }
  await mkdir(destination, { recursive: true })

  const label = sanitizeLabel(options.label)
  const stamp = stampOf()
  const baseName = `${ARCHIVE_PREFIX}${stamp}${label.length > 0 ? `-${label}` : ''}`
  const archivePath = join(destination, `${baseName}.tar.gz`)
  const notePath = join(destination, `${baseName}.md`)
  const stage = join(destination, `.${baseName}.stage`)

  const missing = []
  const copied = []
  try {
    await mkdir(stage, { recursive: true })
    for (const entry of entries) {
      const ok = await copyEntry(home, entry, stage)
      if (ok) {
        copied.push(entry)
      } else {
        missing.push(entry)
      }
    }

    const files = (await walkFiles(stage)).filter(file => !GENERATED_NAMES.has(file.path))
    let bytes = 0
    const manifestEntries = []
    for (const file of files) {
      bytes += file.size
      manifestEntries.push({
        path: file.path,
        size: file.size,
        sha256: await sha256File(join(stage, file.path)),
      })
    }

    const manifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      scope,
      scopeLabel: SCOPE_LABELS[scope],
      label: label.length > 0 ? label : null,
      device: {
        home,
        profile: 'ondevice',
        coreVersion: await readCoreVersion(home),
      },
      totals: { files: manifestEntries.length, bytes },
      entries: copied,
      missing,
      excluded: {
        credentials: ['.credentials.yaml'],
        hostTokens: ['host-ready.json'],
        caches: ['resolve-cache-*.json', 'storages/session_projcache'],
        transient: ['session.lock', 'install-queue', 'open-link', 'node_modules'],
      },
      files: manifestEntries,
    }

    await writeFile(join(stage, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await writeFile(join(stage, RESTORE_NAME), renderRestoreDoc(manifest), 'utf8')

    const topLevel = (await readdir(stage)).sort()
    await tarCreate({
      gzip: true,
      file: archivePath,
      cwd: stage,
      portable: true,
    }, topLevel)

    const digest = await archiveDigest(archivePath)
    const note = renderNote({ manifest, archivePath, digest, scope, baseName })
    await writeFile(notePath, note, 'utf8')

    let pruned = []
    if (options.prune !== false) {
      pruned = await pruneArchives(destination, options.keep)
    }

    return {
      archivePath,
      notePath,
      sizeBytes: digest.sizeBytes,
      sha256: digest.sha256,
      fileCount: manifestEntries.length,
      bytes,
      scope,
      missing,
      pruned,
    }
  } finally {
    await removeTree(stage)
  }
}

/** 备份旁边的「说明」文件：与之前手工备份的 -说明.md 同一形态，方便人直接读。 */
function renderNote({ manifest, archivePath, digest, scope, baseName }) {
  const lines = []
  lines.push(`# DSHM 备份说明（${manifest.createdAt.slice(0, 10)}）`)
  lines.push('')
  lines.push('## 备份文件')
  lines.push('')
  lines.push(`- 文件：\`${archivePath.split(sep).pop()}\``)
  lines.push(`- 大小：${fmtNum(digest.sizeBytes)} 字节（约 ${(digest.sizeBytes / 1024).toFixed(0)} KB）`)
  lines.push(`- SHA-256：\`${digest.sha256}\``)
  lines.push(`- 范围：\`${scope}\`（${SCOPE_LABELS[scope]}）`)
  lines.push('')
  lines.push('## 包含内容')
  lines.push('')
  lines.push(`- 文件数：${manifest.totals.files}；解压后 ${fmtNum(manifest.totals.bytes)} 字节`)
  lines.push(`- 顶层条目：${manifest.entries.map(entry => `\`${entry}\``).join('、')}`)
  if (manifest.missing.length > 0) {
    lines.push(`- 不存在而跳过的条目：${manifest.missing.map(entry => `\`${entry}\``).join('、')}`)
  }
  lines.push('')
  lines.push('## 如何恢复')
  lines.push('')
  lines.push('```sh')
  lines.push('# 1. 退出 DSHM 应用；2. 留底现有会话')
  lines.push('mv "$DSHM_HOME/sessions" "$DSHM_HOME/sessions.before-restore"')
  lines.push(`# 3. 解压（归档根目录与 $DSH_HOME 同构）`)
  lines.push(`tar -xzf ${baseName}.tar.gz -C "$DSHM_HOME"`)
  lines.push('# 4. 重开 DSHM')
  lines.push('```')
  lines.push('')
  lines.push('> 归档内还有 `RESTORE.md` 与 `dshm-backup.manifest.json`（逐文件 sha256）。')
  lines.push('> 备份不含账号凭据与宿主令牌。')
  lines.push('')
  return `${lines.join('\n')}\n`
}

/**
 * 校验归档：按 manifest 逐文件核对 sha256/大小，并报告缺失/多出/不一致。
 * 解压到目标目录旁的临时目录完成校验，结束后清理（除非 keepExtracted）。
 */
export async function verifyArchive(options) {
  const archivePath = resolve(options.archive)
  let info
  try {
    info = await stat(archivePath)
  } catch {
    throw new Error(`备份文件不存在：${archivePath}`)
  }
  if (!info.isFile()) {
    throw new Error(`不是文件：${archivePath}`)
  }
  const dest = resolve(options.destination ?? dirname(archivePath))
  await mkdir(dest, { recursive: true })
  const stamp = stampOf()
  const workDir = join(dest, `.${ARCHIVE_PREFIX}verify-${stamp}-${Math.random().toString(16).slice(2, 8)}`)

  try {
    await mkdir(workDir, { recursive: true })
    await tarExtract({ file: archivePath, cwd: workDir, strict: true, chmod: false, noMtime: true })
    const manifestPath = join(workDir, MANIFEST_NAME)
    let manifest
    try {
      manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    } catch {
      throw new Error(`归档里没有可读的 ${MANIFEST_NAME}：这不是 dshm-backup 生成的备份，或归档已损坏`)
    }
    if (manifest?.format !== FORMAT) {
      throw new Error(`归档格式不符（format=${String(manifest?.format)}），拒绝按 DSHM 备份处理`)
    }
    if (manifest.formatVersion !== FORMAT_VERSION) {
      throw new Error(`归档格式版本 ${String(manifest.formatVersion)} 与本插件（${FORMAT_VERSION}）不兼容`)
    }

    const declared = Array.isArray(manifest.files) ? manifest.files : []
    const declaredPaths = new Set(declared.map(entry => entry.path))
    const missing = []
    const mismatched = []
    for (const entry of declared) {
      const abs = safeJoin(workDir, entry.path)
      let actual
      try {
        const st = await stat(abs)
        if (!st.isFile()) {
          missing.push(entry.path)
          continue
        }
        actual = { size: st.size, sha256: await sha256File(abs) }
      } catch {
        missing.push(entry.path)
        continue
      }
      if (actual.size !== entry.size || actual.sha256 !== entry.sha256) {
        mismatched.push({ path: entry.path, expected: entry.sha256, actual: actual.sha256 })
      }
    }
    const onDisk = (await walkFiles(workDir)).map(file => file.path)
    const extra = onDisk.filter(path => !declaredPaths.has(path) && !GENERATED_NAMES.has(path))

    const ok = missing.length === 0 && mismatched.length === 0
    const digest = await archiveDigest(archivePath)
    return {
      ok,
      archivePath,
      sizeBytes: digest.sizeBytes,
      sha256: digest.sha256,
      createdAt: typeof manifest.createdAt === 'string' ? manifest.createdAt : null,
      scope: typeof manifest.scope === 'string' ? manifest.scope : null,
      fileCount: declared.length,
      missing,
      mismatched,
      extra,
    }
  } finally {
    await removeTree(workDir)
  }
}

/** 把归档解到独立目录（绝不直接写 $DSH_HOME），并核对完整性。 */
export async function restoreArchive(options) {
  const archivePath = resolve(options.archive)
  const stamp = stampOf()
  const target = resolve(options.target ?? join(options.destination ?? dirname(archivePath), `dshm-restore-${stamp}`))
  const verify = await verifyArchive({ archive: archivePath, destination: dirname(archivePath) })
  if (!verify.ok) {
    const detail = [
      verify.missing.length > 0 ? `缺失 ${verify.missing.length} 个文件` : '',
      verify.mismatched.length > 0 ? `${verify.mismatched.length} 个文件校验值不一致` : '',
    ].filter(Boolean).join('，')
    throw new Error(`归档校验未通过（${detail}），已停止恢复；请换用其它备份或先排查损坏原因`)
  }
  await mkdir(target, { recursive: true })
  await tarExtract({ file: archivePath, cwd: target, strict: true, chmod: false, noMtime: true })
  return { target, fileCount: verify.fileCount, sha256: verify.sha256 }
}

/** 解压时防路径穿越：解析后的路径必须仍在 root 内。 */
function safeJoin(root, rel) {
  const abs = resolve(root, rel)
  const base = resolve(root)
  if (abs !== base && !abs.startsWith(`${base}${sep}`)) {
    throw new Error(`归档内路径越界：${rel}`)
  }
  return abs
}

/** 列出归档内的顶层条目（不落盘，用于快速看内容）。 */
export async function listArchiveEntries(archivePath) {
  const names = []
  await tarList({
    file: resolve(archivePath),
    onReadEntry: entry => {
      names.push(entry.path)
    },
  })
  return names
}

/** 相对路径（用于结果里的展示）。 */
export function displayPath(from, to) {
  return relative(from, to)
}
