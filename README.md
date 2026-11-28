# 飞书 AI 公众号热点雷达 (Feishu AI Radar)

零第三方依赖、不碰谷歌账号登录态（0 封号风险），定时抓取全球 AI 圈高价值动态，以交互卡片形式推送到你的飞书群。

## 监控信源（全部为公开 RSS / 官方公开 API）
- **大厂官方**：OpenAI News、Anthropic News、Google AI Blog、Google DeepMind
- **海外极客与外媒**：Hacker News 首页高赞 AI 帖、TechCrunch AI、The Verge AI
- **开源飙升项目**：GitHub 近 7 天高星 AI / Agent / LLM 仓库
- **中文 AI 媒体**：量子位、IT之家（AI 筛选）、爱范儿（AI 筛选）、少数派（AI 筛选）、Solidot（AI 筛选）
- **前沿论文**：HuggingFace Daily Papers 高赞 Top 3

## 快速使用
1. 在飞书新建一个只有你自己的群 → 右上角设置 → **群机器人** → **添加自定义机器人**。
2. 勾选 **签名校验**（推荐），复制 **Webhook 地址** 和 **签名密钥**。
3. 填入 `.env` 文件中的 `FEISHU_WEBHOOK_URL` 和 `FEISHU_WEBHOOK_SECRET`。
4. 测试连接：`node radar.mjs --test`
5. 正式推送：双击 `run_now.bat` 或运行 `node radar.mjs`（只看预览不推送加 `--dry-run`，强制重推加 `--force`）。

## 两种定时运行方式
- **本机定时（Windows 计划任务）**：在 PowerShell 运行 `.\setup_schedule.ps1`（默认每天 `08:30` 和 `18:30` 自动推；取消加 `-Uninstall`）。
- **云端 24 小时免费定时（电脑关机也能推）**：把本文件夹推到你自己的 **GitHub 私有仓库**，在仓库 `Settings -> Secrets and variables -> Actions` 里填入 `FEISHU_WEBHOOK_URL`（以及可选的 `FEISHU_WEBHOOK_SECRET`），`.github/workflows/radar.yml` 会自动每天定时运行。
