# @fraqjs/kernel

## 1.2.0

### Minor Changes

- da981f5: 移除 `ContextBuilder`，将 `defineContext` 简化为单一 `setup` 回调函数，并同步精简 Fraq Core 与 CLI 的上下文定义

### Patch Changes

- 74b1815: 修复 `LifecycleManager` 在父子并发启停、启动失败回滚与重试、以及子上下文停止后脱离父级时的状态机问题
- e6a53e1: 补齐插件安装、服务提供/解析与事件订阅的生命周期状态守卫，隔离 `logBus` 与 fork 过滤器的回调异常，并在停止时清理服务与事件总线监听
- 7578df6: 修复插件 Proxy 的 `this` 绑定、注入命名冲突校验与 trap 补全，并修复 `Router.withMeta()` 丢失 `activationResolver` 及子上下文继承旧值的问题

## 1.1.1

No changes in this release.

## 1.1.0

### Minor Changes

- c542817: 将 random、hono、webui-gateway 和 kysely 迁移为基于 `@fraqjs/kernel` 的 common plugin，并让通用插件上下文支持 `timeout` 与 `interval`
- b832066: 将 `timeout` 和 `interval` 集成到 `@fraqjs/kernel`
- 3a0704a: 将日志系统集成到 `@fraqjs/kernel`，并引入 `ctx.logBus` 作为事件总线

## 1.0.0

### Major Changes

- c19c38e: 这是 Fraq 的第一个正式版，包含了已经稳定的 API。从 v1.0.0 开始，@fraqjs 下所有包将同步版本号。
