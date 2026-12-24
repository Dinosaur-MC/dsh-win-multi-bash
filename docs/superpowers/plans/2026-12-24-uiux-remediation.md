# UI/UX 审计改造实施计划（2026-12-24）

来源：`.temp/uiux-audit-handoff-2026-12-24.md`（审计只读交付）。用户已授权「全部 + 全局样式优化」；提交/发版不在本次范围。

## 范围与验收

1. P1 hosts 保存门禁：`RowConfigForm.project().invalid` 反映 hosts 非法；`save()` 在 invalid 时不再部分写入或静默跳过；移除 HostsEditor 内部 Save，唯一保存入口是官方 SettingsForm。
2. hosts 交互模型：每个主机一张 rowCard；行头只留 alias/Default 标记、target、错误计数、紧凑 Edit/Test/Delete；同一时刻只编辑一行（原位展开）；删除走 Modal 确认并指名 alias；单一 Add 入口；清空改「恢复默认主机配置」并保留确认。
3. hosts a11y/视觉：radio 的 aria-label 带 alias；错误计数为 polite live region；官方输入尺寸（32px/14px）、2px focus ring、coarse pointer 16px、2 列 fieldPair（≤560px 单列）、官方 Tag/Button/Modal；卡片用官方 border/radius token。
4. SshApprovalCard：两按钮（Reject outline + Allow primary）+ remember Checkbox（勾选时 Allow 走 session scope，未勾选走 once）；Enter→当前 Allow、Escape→Reject；保持 IME/焦点保护；CSS 对齐官方（.remember/.actions）。
5. 终端会话：改注册 session-panel activity（`sessionPanelActivities`，可选服务），经 keyed slots 提供 icon 与 content；content 用 TerminalBlock 渲染输出（command、copyText、runStateDot:false、maxLines:Infinity）；onStop 交给官方两段确认；移除 header popover，故焦点恢复问题消失。
6. 文案：session/conversation 统一为 session；`requireSandboxRemote.label/hint` 语义一致；清空文案改准确。
7. 全局样式：统一样式里的 focus-visible 2px ring、输入 32px/14px、卡片 token 与 coarse pointer 规则。

## 实施顺序（TDD）

- 先加失败测试：`smoke/audit.test.mjs` 的 hosts 表单 invalid 门禁与 save 阻断；随后改 `RowConfigForm.project()/save()`。
- 重写 HostsEditor 为 rowCard：更新/替换旧结构断言（fieldset、双开 expandedRows、内部 save、清空 two-step 文案），新增单编辑、Modal 删除确认、radio aria-label 带 alias 的测试。
- SshApprovalCard 语义改造后，改写原三按钮/Enter→allowOnce 相关断言。
- 终端：替换 `TerminalHeaderAction` 为 `TerminalActivity`（activity observe + content slot 组件）；改写 L9483 注册测试为 activity + slot 注册断言，补纯函数映射测试。
- 最后：README 相关描述若失效需同步（README 有 10000 字符上限与 i18n 哈希守卫），跑守卫。

## 文件

- `lib/client.js`：form model / HostsEditor / fieldControl / RowConfigCard / CSS / SshApprovalCard / 终端 activity / apply / dictionaries。
- `smoke/audit.test.mjs`：上述行为断言。
- README.md / README.zh.md / README.i18n.yaml：仅在文案/行为描述过期时同步（保持哈希守卫）。

## 验证

- `node --check lib/client.js`；`npm test`（driver）；full audit 需 danger-full-access。
- 0.4.0-alpha.1 隔离树（`.temp/rt-040a1`）同步 client.js 后 driver + full audit。
- `npm pack --dry-run`；README 长度/哈希守卫；`git diff --check`（LF）。
