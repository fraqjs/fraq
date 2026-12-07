---
"@fraqjs/kernel": patch
"@fraqjs/fraq": patch
---

修复插件 Proxy 的 `this` 绑定、注入命名冲突校验与 trap 补全，并修复 `Router.withMeta()` 丢失 `activationResolver` 及子上下文继承旧值的问题
