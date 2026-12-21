# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-21

### Added

- 签到流程末尾自动「公益余额续期 24 小时」：用 api 站网页登录令牌调续期接口延长快到期余额批次；无令牌跳过并提示，续期失败不影响签到兑换（接口路径 `ZX.renewPaths` 为推断，未实测）。

## [0.1.0] - 2026-12-21

### Added

- 12ZX 独立 Magpie 插件：原生访问凭证登录，凭证自动识别（主站 Cookie 只粘 session-token 值自动补前缀，或 `sk-` 令牌）。
- 填 api 站网页登录令牌/PAT 时自动从 api 面板拉取已有 `sk-` 令牌作推理 key；主站 Cookie 只管签到兑换（已实测 api 站独立登录态，Cookie 抓不了令牌）。
- 原生 `auth.checkin` 自动签到：首次登录任务、每日签到、AI 生成任务补调用、算力全部兑换为 AI 分站代币（幂等，不重复扣）。
- 模型列表登录后从 `/v1/models` 实时拉取，用量卡显示等级与算力。
- 单元测试（mock fetch）、CI 与 tag 发布工作流。

[Unreleased]: https://github.com/yxr1995-maker/magpie-12zx/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/yxr1995-maker/magpie-12zx/releases/tag/v0.1.0
