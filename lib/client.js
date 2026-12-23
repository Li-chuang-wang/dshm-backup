/**
 * dshm-backup 的浏览器半侧（Web 客户端插件）。
 *
 * 在会话标题旁渲染一个「手动备份」按钮。点击后通过 DSH 内置的 commands Remote
 * 调用 Host 侧注册的 `/backup` 用户命令——与模型工具 dshm_backup 的 create
 * 走同一个备份核心，不经过模型、不产生用户消息。
 *
 * 文件内容契约（见 @deepseek-ai/dsh-client-modules）：
 *   - 执行脚本只登记 factory：window.__ModuleLoader__.load({ id, factory })
 *   - factory(require) 惰性执行，返回 Cordis 插件模块（inject / apply）
 *   - 包名、Loader 行、注册 id 三者必须一致：dshm-backup
 */

window.__ModuleLoader__.load({
  id: 'dshm-backup',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const COMMAND = '/dshm-backup'

    /** 把 command.execute 的返回值折叠成界面可读的文本。 */
    function resultText(execution) {
      if (!execution || typeof execution !== 'object') {
        return { ok: false, text: '未收到宿主返回结果' }
      }
      const result = execution.result
      if (!result || typeof result !== 'object') {
        return { ok: false, text: '未收到宿主返回结果' }
      }
      const text = typeof result.text === 'string' ? result.text : ''
      return { ok: result.kind === 'success', text }
    }

    /** 会话标题旁的「手动备份」按钮。 */
    function BackupButton({ sessionId, remoteCommands }) {
      const [busy, setBusy] = React.useState(false)
      const [feedback, setFeedback] = React.useState(null)

      const onClick = async () => {
        if (busy) return
        if (!sessionId || !remoteCommands) {
          setFeedback({ ok: false, text: '当前会话不可用，无法执行备份' })
          return
        }
        setBusy(true)
        setFeedback(null)
        try {
          const response = await remoteCommands.execute(sessionId, COMMAND, [])
          if (!response || response.ok !== true) {
            const message = response && response.error
              ? `${response.error.code || 'ERROR'}: ${response.error.message || '命令执行失败'}`
              : '命令执行失败'
            setFeedback({ ok: false, text: message })
          } else {
            setFeedback(resultText(response.value))
          }
        } catch (error) {
          setFeedback({ ok: false, text: error instanceof Error ? error.message : String(error) })
        } finally {
          setBusy(false)
        }
      }

      const label = busy ? '备份中…' : '手动备份'
      return h('span', {
        style: { display: 'inline-flex', alignItems: 'center', gap: '6px', minWidth: 0 },
      }, [
        h('button', {
          key: 'btn',
          type: 'button',
          title: '立即备份一次 DSHM 数据（会话 + 技能 + 可迁移配置）到工作区的 DSHM备份 文件夹',
          'aria-busy': busy ? 'true' : undefined,
          disabled: busy,
          onClick,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
            height: '28px',
            padding: '0 10px',
            borderRadius: '8px',
            border: '1px solid var(--dsw-alias-border-layout, rgba(128,128,128,0.35))',
            background: 'transparent',
            color: 'var(--dsw-alias-label-primary, inherit)',
            font: 'inherit',
            fontSize: '13px',
            cursor: busy ? 'default' : 'pointer',
            opacity: busy ? 0.6 : 1,
            whiteSpace: 'nowrap',
          },
        }, [
          h('span', { key: 'icon', 'aria-hidden': 'true' }, '💾'),
          h('span', { key: 'text' }, label),
        ]),
        feedback
          ? h('span', {
            key: 'fb',
            role: 'status',
            title: feedback.text,
            style: {
              maxWidth: '240px',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              fontSize: '12px',
              color: feedback.ok
                ? 'var(--dsw-alias-label-secondary, inherit)'
                : 'var(--dsw-alias-label-error, #d33)',
            },
          }, feedback.ok ? '已备份' : '备份失败')
          : null,
      ])
    }

    return {
      inject: ['slots', 'remote', 'remote.commands'],
      apply(ctx) {
        const remoteCommands = ctx.remote.commands
        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
          { name: 'conversation.session.header.actions', id: 'dshm-backup', order: 100 },
          props => h(BackupButton, {
            sessionId: props.sessionId,
            remoteCommands,
          }),
        ))
      },
    }
  },
})
