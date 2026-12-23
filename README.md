# dshm-backup

给 DSHM（鸿蒙端 DeepSeek Harness）用的备份插件。装上之后模型多一个工具：

```text
dshm_backup(action=create|list|verify|restore|prune, ...)
```

它把 DSHM 自己的数据目录（`$DSHM_HOME`）打包成 `tar.gz`，同时生成逐文件 sha256 清单
和一份中文恢复说明。不再需要「记住几条 tar 命令」，也不用担心备份里混进登录凭据。

## 为什么是插件

DSHM 跑在应用沙箱里，很多档位（手机/平板）根本没有可用的 shell 或子进程
（鸿蒙不允许应用随便建进程），所以「备份会话」只能由 Host 进程内的代码完成。
插件就是那段代码：随应用启动而加载，注册一个模型可见的工具，读写 `$DSHM_HOME`、
压缩、算哈希、写说明，全部用 Node 内置模块。

## 备份范围

| scope | 内容 |
|---|---|
| `sessions` | 只备份 `sessions/`（会话正文，最小、最常用） |
| `data`（默认） | `sessions/`、`skills/`、`profiles/ondevice/` 的可迁移配置、`storages/workspace.json`、根目录状态 json |
| `full` | `data` 的全部 + `storages/`（不含派生缓存）+ `speech-to-text/` |

**永远不备份**（会写进说明里）：

- `.credentials.yaml`（账号凭据）、`host-ready.json`（宿主令牌，含 token）；
- `resolve-cache-*.json`、`storages/session_projcache`（可重建的缓存）；
- `session.lock`、`install-queue/`、`open-link/`、`node_modules/`（运行期临时物）；
- 工作区里的用户文件（那是用户自己的目录，不属于 DSHM 数据）。

## 产物

```
dshm-backup-20261207-190500[-label].tar.gz   归档（根目录与 $DSH_HOME 同构）
dshm-backup-20261207-190500[-label].md       人读的说明：大小 / SHA-256 / 范围/恢复步骤
```

归档内另有：

- `RESTORE.md`：同上的恢复步骤；
- `dshm-backup.manifest.json`：逐文件 `size` + `sha256`，`verify` 用它核对。

## 五个动作

- `create`：新建备份（默认范围为 `data`、默认输出到当前会话工作区），成功后按 `keep`（默认 5）清理旧备份；
- `list`：列出目标目录里已有的备份；
- `verify`：解到临时目录，逐文件核对 sha256/大小，报告缺失、不一致、多出的文件；
- `restore`：先 `verify`，通过后**解压到独立目录**（默认 `<目标目录>/dshm-restore-<时间戳>`），
  只给恢复步骤，**绝不自动覆盖正在使用的 `$DSH_HOME`**；
- `prune`：按保留份数清理旧备份（连同说明 `.md`）。

## 界面按钮与用户命令

除了模型工具，插件还提供一条不经模型的手动通道：

- **「手动备份」按钮**：装好后 Web 界面会话标题旁会多一个「💾 手动备份」按钮（注册在
  `conversation.session.header.actions` slot）。点击即备份一次 `data` 范围，完成后显示
  「已备份」或「备份失败」，失败原因在提示里。
- **`/dshm-backup` 用户命令**：在输入框里直接敲 `/dshm-backup` 回车也触发同一次备份。
  这是 Host 侧的 `commands` 用户命令（不进入模型请求、不产生用户消息，只在会话日志里
  留下一对 `command/run` / `command/done` 记录）。

两者都调用与 `dshm_backup(action: "create")` 相同的备份核心，输出到默认的 `DSHM备份`
目录（可被 `config.destination` 覆盖）。按钮是浏览器半侧插件（`lib/client.js`，声明在
`package.json` 的 `dsh.client` + `exports["./client"]`），有 `dsh.commands` 服务；
没有 commands 服务的环境里工具仍照常可用。

## 安装

```sh
DSHM_HOME=/data/storage/el2/base/haps/entry/files/dsh/home sh install-dshm-backup.sh
```

脚本做三件事：把包复制到 `$DSHM_HOME/profiles/ondevice/node_modules/dshm-backup`、
放开读权限、在用户层 patch `$DSHM_HOME/cordis.patch.yml` 追加一行 `insert`
（已存在则跳过）。跑完重启 DSHM 应用生效。

也可以直接在 Web 界面「插件 → 添加插件 → 安装第三方插件」里填：

```text
github:Li-chuang-wang/dshm-backup
```

装好后重启 DSHM。本仓库的 `cordis.patch.yml` 是组合包配置层，默认
`config.destination: DSHM备份`（相对路径按会话工作区解析），带界面的 DSH 会同时加载
`lib/client.js` 里的「手动备份」按钮。

想改默认值（例如默认范围、保留份数、输出目录），在用户层 patch 的那一行上加 `config`：

```yaml
- id: dshm-backup
  name: dshm-backup
  config:
    scope: sessions
    keep: 10
    destination: /storage/Users/currentUser/Download/com.dshm.dshclient
```

## 卸载

1. 删掉 `$DSHM_HOME/cordis.patch.yml` 里的 `- insert:` / `id: dshm-backup` / `name: dshm-backup`
   三行（连同上面两行注释共 5 行）；
2. `rm -rf "$DSHM_HOME/profiles/ondevice/node_modules/dshm-backup"`；
3. 重启 DSHM。

## 实现要点

- `lib/index.js`：工具注册与动作分派，参数/输出 schema；`inject = ['tools', 'commands']`
  （`commands` 用于注册 `/dshm-backup` 用户命令，注册失败只打警告不拖垮工具），
  工作目录服务用 `ctx.get('workingDirectory')` 判空取（拿不到就退回 `process.cwd()`，不让插件 pending）。
- `lib/client.js`：浏览器半侧（lazy-CJS 工厂，`window.__ModuleLoader__.load({ id: 'dshm-backup', factory })`），
  在会话标题旁注册「手动备份」按钮；点击后经 `ctx.remote.commands.execute(sessionId, '/dshm-backup', [])`
  调用 Host，`inject = ['slots', 'remote', 'remote.commands']`。
- `lib/backup.js`：备份核心（范围定义、排除规则、暂存复制、manifest、tar.gz、校验、恢复、清理），
  与 Cordis 解耦，纯函数便于单测。
- `lib/vendor/tar.min.js`：随包携带的 `tar@7.5.23` ESM 构建（BlueOak-1.0.0，见
  `tar.LICENSE.md`）。端侧没有 npm 安装通道，所以依赖必须自带；它只依赖 Node 内置模块。
- 平台约束：纯 JS、无原生模块、无子进程、无 WASM、无后台线程（端侧 `--jitless`）。

## 边界，如实说

- 备份是**一致性快照的近似**：复制期间新写入的会话可能落在两份备份之间；要严格一致请先退出应用再备份。
- 恢复**不自动覆盖**线上数据，最后一步（把解压内容盖回 `$DSHM_HOME`）由人来做。
- 不含凭据，恢复后可能需要重新登录。
- 恢复出的文件时间戳是解压时间（端侧 `futime` 被沙箱拒，`verify` 只核对内容 sha256）。
- 核心升级不会删掉这个包，但如果 DSHM 改了 profile 结构或工具 API，插件可能需要跟着改。
