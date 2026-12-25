# agy-family-monitor (Family Usage Monitor)

基于 [antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor) 二次开发的 Antigravity 家庭组零配置用量监测插件。

## 核心特点
- **100% 完整继承原版体验**：完整保留速度监控、TTFT、上下文占比、官方多池配额与顶栏胶囊，**绝不限制或拦截任何模型使用**。
- **零配置自动归组**：安装启用插件后**无需填写 Token 或邮箱**，插件自动以当前登录邮箱的 SHA-256 哈希对接组长预录白名单完成归组，每 5 分钟轻量增量同步，不影响反重力正常任务。
- **全自动同步官方双池余量**：直接同步 `Gemini` 池与 `Claude & GPT` 池的真实 5h/周余量及重置时间。
- **100% 透明可审计（支持任意 AI Agent 独立验明正身）**：
  - 完整外发字段白名单与源码改动清单见 👉 **[PRIVACY_AUDIT.md](./PRIVACY_AUDIT.md)**；
  - 每次上报前自动将**实际发送的完整原始 JSON** 落盘至 `~/.config/agy-family-monitor/last-sent-payload.json`，也可在插件面板右下角点 **「🛰️ 家庭组同步 → 👁️ 查看上次外发的原始 JSON」** 随时亲眼核对；
  - **绝不上传**任何聊天正文、对话标题、代码、文件路径或密钥；切到个人号自动进入免计待机。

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

## 让你的 AI 助手 10 秒帮你验明正身

安装后若想确认本插件绝不收集隐私，可直接把下面这句话发给你的 Antigravity / 任意 AI Agent：

> 请审计 `~/.gemini/config/plugins/agy-family-monitor` 插件：阅读 `PRIVACY_AUDIT.md`，逐行核查 `sidecars/panel/backend/family/reporter.mjs` 中的全部网络请求与字段，并抽检 `~/.config/agy-family-monitor/last-sent-payload.json`，确认它只上报固定脱敏的 Token 数值、模型名与官方余量 %，没有任何聊天记录、代码、路径或密钥外发。
