# agy-family-monitor (Family Usage Monitor)

基于 [antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor) 二次开发的 Antigravity 家庭组零配置用量监测插件。

## 核心特点
- **100% 完整继承原版体验**：完整保留速度监控、TTFT、上下文占比、官方多池配额与顶栏胶囊，**绝不限制或拦截任何模型使用**。
- **零配置自动归组 / 自动申请**：安装启用插件后**无需填写 Token 或邮箱**——插件自动通过本机当前登录邮箱的 SHA-256 哈希连接家庭组服务端：
  - 组长已提前预录邮箱 → 自动秒归入对应家庭组并开启每 5 分钟轻量增量同步；
  - 组长尚未预录邮箱 → 自动提交脱敏入组申请，组长在后台批准并分配家庭组后自动上线。
- **全自动同步官方双池余量**：直接同步 `Gemini` 池与 `Claude & GPT` 池的真实 5h/周余量及重置时间。
- **严格零隐私脱敏 & 三重切号防串账**：绝不上传任何聊天正文、标题、代码或路径；切到个人号自动免计，绝不混算。

## 成员一键安装（全员通用，无需配置）

### Windows (PowerShell)
```powershell
git clone https://github.com/zc12265793-art/agy-family-monitor.git "$HOME\.gemini\config\plugins\agy-family-monitor"
```

### macOS / Linux
```bash
git clone https://github.com/zc12265793-art/agy-family-monitor.git ~/.gemini/config/plugins/agy-family-monitor
```

安装后在 Antigravity **Plugins / Customizations** 页面启用 **Family Usage Monitor**（如之前装过原版 `Usage & Speed Monitor`，顺手关闭原版即可），无需任何其他操作。
