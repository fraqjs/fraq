---
"@fraqjs/kernel": patch
---

修复 `LifecycleManager` 在父子并发启停、启动失败回滚与重试、以及子上下文停止后脱离父级时的状态机问题
