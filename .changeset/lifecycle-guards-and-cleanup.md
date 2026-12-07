---
"@fraqjs/kernel": patch
"@fraqjs/fraq": patch
---

补齐插件安装、服务提供/解析与事件订阅的生命周期状态守卫，隔离 `logBus` 与 fork 过滤器的回调异常，并在停止时清理服务与事件总线监听
