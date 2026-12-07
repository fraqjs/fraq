# @fraqjs/fraq

## 1.2.0

### Patch Changes

- ad4cd93: 修复 WebSocket 事件源握手取消、`access_token` 编码与错误信息丢失问题，并改进重连退避重置条件、jitter 及子上下文重连配置继承
- e6a53e1: 补齐插件安装、服务提供/解析与事件订阅的生命周期状态守卫，隔离 `logBus` 与 fork 过滤器的回调异常，并在停止时清理服务与事件总线监听
- 7578df6: 修复插件 Proxy 的 `this` 绑定、注入命名冲突校验与 trap 补全，并修复 `Router.withMeta()` 丢失 `activationResolver` 及子上下文继承旧值的问题
- da981f5: 移除 `ContextBuilder`，将 `defineContext` 简化为单一 `setup` 回调函数，并同步精简 Fraq Core 与 CLI 的上下文定义
- Updated dependencies [74b1815]
- Updated dependencies [e6a53e1]
- Updated dependencies [7578df6]
- Updated dependencies [da981f5]
  - @fraqjs/kernel@1.2.0

## 1.1.1

### Patch Changes

- e696d63: 优化命令 tokenizer 和 router
- @fraqjs/kernel@1.1.1

## 1.1.0

### Minor Changes

- b832066: 将 `timeout` 和 `interval` 集成到 `@fraqjs/kernel`
- 3a0704a: 将日志系统集成到 `@fraqjs/kernel`，并引入 `ctx.logBus` 作为事件总线

### Patch Changes

- Updated dependencies [c542817]
- Updated dependencies [b832066]
- Updated dependencies [3a0704a]
  - @fraqjs/kernel@1.1.0

## 1.0.0

### Major Changes

- c19c38e: 这是 Fraq 的第一个正式版，包含了已经稳定的 API。从 v1.0.0 开始，@fraqjs 下所有包将同步版本号。

### Patch Changes

- Updated dependencies [c19c38e]
  - @fraqjs/kernel@1.0.0
