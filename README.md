# agy-family-monitor (Family Usage Monitor)

基于 [antigravity-usage-monitor](https://github.com/yuhuan-dev/antigravity-usage-monitor) 二次开发的 Antigravity 家庭组用量监测插件。

## 核心特点
- **100% 完整继承原版体验**：完整保留速度监控、TTFT、上下文占比、官方多池配额与顶栏胶囊，**绝不限制或拦截任何模型使用**。
- **全自动同步官方 5h / 周池真实剩余 %**：直接从本机 Antigravity Language Server 读取真实官方配额与重置时间并推送至家庭组看板，无需手动校准。
- **严格零隐私脱敏**：仅上报聚合后的 Token 数值、模型名、4 档思考强度（`Low` / `Medium` / `High` / `XHigh`）、官方余量 % 与设备哈希，**绝不上传任何聊天内容、标题、代码或文件路径**。
- **面板内置一键绑定**：打开插件面板右下角 **「🛰️ 家庭组同步」**，填入组长提供的服务器地址、成员 Token 和绑定的家庭组邮箱即可。

## 成员安装方式

### Windows (PowerShell)
```powershell
git clone https://github.com/zc12265793-art/agy-family-monitor.git "$HOME\.gemini\config\plugins\agy-family-monitor"
```

### macOS / Linux
```bash
git clone https://github.com/zc12265793-art/agy-family-monitor.git ~/.gemini/config/plugins/agy-family-monitor
```

安装后在 Antigravity **Plugins / Customizations** 页面开启 **Family Usage Monitor**（如果之前装过原版 `Usage & Speed Monitor`，建议关闭原版以免顶栏出现两个胶囊），然后点开面板右下角 **「🛰️ 家庭组同步」** 填入组长发的 Token 即可。
