# Changelog

## [0.1.15] - 2026-12-24

### Changed

- 「自动更新APIkey」与「自动续期余额」默认改为关闭（自动续期被 Turnstile 拦、手动点即可）；「自动更新余额」显示保持默认开。已保存的开关值不受影响，需在插件选项里手动关。

## [0.1.14] - 2026-12-24

### Fixed

- 余额仍重复：宿主把顶层 `balance` 渲染成「余额 …」、又把每个 window 渲染成「名称 …」，v0.1.13 只改 `display` 没用。现余额只放顶层，不再建「公益余额」window；「24 小时内到期 $X」改为独立 aside window。

## [0.1.13] - 2026-12-23

### Fixed

- 余额左右重复显示：宿主左边渲染 `balanceText`、右边渲染 `display`，此前两边都拼了余额与到期时间。现右边只显示不重复的「24 小时内到期 $X」（拿不到时不显示），余额、已用、到期只在左边出现一次。顺带修一个写死日期的过期测试（固定 2026-12-22 的 now 过期后失败），改用当前时间。

## [0.1.12] - 2026-12-23

### Fixed

- 没显示使用金额：余额汇总接口不带已用金额（`usedUsd` 恒为 null），此前汇总成功后不再调 `/api/user/self`，且已用金额只拼在宿主主窗口不渲染的 `display` 里。现汇总成功后仍调 `/api/user/self` 补 `used_quota`（及缺失的用户名），`/self` 失败不影响余额显示；已用金额并入主窗口渲染的 `balanceText`，如「$1163.50 · 已用 $149.30 · 21.6 小时后到期（…）」，拿不到时不显示、不编造。

## [0.1.11] - 2026-12-22

### Fixed

- 余额显示成 $581392780.00：余额汇总 `balance` 实测是 quota 原始单位而非美元（581392780 / 500000 ≈ $1162.79），此前已验证分支直接当美元显示。现 `balance` 与 `expiring_quota_24h` 大于 100000 时按 quota 单位除以 500000 换算，小值仍按美元直用避免误伤；宽容解析路径阈值同步。
- 登录报「连接 api.12zx.net 面板失败」：请求层此前超时 20 秒（模型列表 15 秒）、零重试，连接失败原因被吞。现面板/模型列表请求超时放宽到 30 秒；连接失败时幂等请求（GET 等）自动重试 2 次（间隔 1 秒、3 秒），POST 不自动重放防重复执行；重试耗尽后登录/额度/续期报错带底层原因码（如 `ECONNRESET`、`ETIMEDOUT`）和尝试次数。代理仍由 Magpie 宿主决定。

## 0.1.10

- Fix switches reading as off while the UI shows on: only explicit
  false/0/'false'/'off' counts as off; undefined/null/unknown host
  values fall back to default-on, string/number/wrapped values are
  normalized, and switch values are re-read live on each use instead
  of only at plugin creation.

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.9] - 2026-12-22

### Fixed

- 余额到期仍没显示：Magpie 主窗口只渲染额度 `balanceText`、不渲染 `display` 里的到期文案（API key 在 aside 窗口所以能显示）。现把到期并入 `balanceText`，如「$1163.50 · 21.6 小时后到期（2026/12/23 17:42:00）」；拿不到到期明说「到期时间未知」同样并入。`display` 完整文案保留。补嵌套 summary 层级与宽容到期扫描（批次列表混合键名、倒计时字段）测试。

## [0.1.8] - 2026-12-22

### Fixed

- 余额到期时间没显示：余额汇总改明确解析实测字段 `balance`（美元）、`nearest_expiry_at`（秒级时间戳）、`expiring_quota_24h`，额度/签到/定时检查显示「公益余额 $X，Y 小时后到期（具体时间），24 小时内到期 $Z」。
- 设置页看不到三个自动开关：此前只在 package.json `magpie.options` 写了示例值，供应商设置页不渲染。现按 Magpie 官方插件规范在 `auth.options` 声明三个开关（自动更新余额/自动更新APIkey/自动续期余额，默认开），出现在 12ZX 供应商设置页的 Plugin options 区，值经 `input.magpie.option` 实时读取；旧 JSON 选项仍兼容。

## [0.1.7] - 2026-12-22

### Added

- 过期前自动更新：插件拿到凭证后启动后台定时器，每 10 分钟检查余额与 API key 到期时间（防重复、卸载清理），任一剩余不足 1 小时自动续期/新建并保存；余额续期被 Turnstile 拒时日志明确提示手动续。三个自动开关分别控制，不再只绑签到。
- 额度与签到结果明确显示到期时间：「公益余额 $X，X 小时后到期（具体时间）」与「API key 剩余 X 小时后到期（具体时间）」。余额到期取余额汇总/用户信息最近一批额度到期字段，key 到期取 `/api/token` 列表当前 key 的 `expired_time`；解析不到写「到期时间未知」，永不过期写「永不过期」。

## [0.1.6] - 2026-12-22

### Changed

- 续期接口改真实路径（扒 api.12zx.net 前端 bundle 实测）：余额续期 `POST /api/user/self/public-quota/renew`（body `{}`），令牌续期 `POST /api/token/{tokenId}/renew`，不再试推断候选路径。两者控制台都带 `X-Turnstile-Token` 人机验证头，插件尝试无验证调用，被拒时明确报告需 Turnstile 人机验证、请到 api.12zx.net 手动点续期（不影响签到兑换，令牌续期失败仍自动新建）。
- 额度显示优先调真实余额汇总 `GET /api/user/self/public-quota/summary`，字段名未知做宽容解析（递归找 balance/quota/expire 相关数值，quota 字段按 `500000 = $1` 换算、balance 字段按美元），解析不到回退 `/api/user/self`。

## [0.1.5] - 2026-12-22

### Added

- 额度显示：`auth.usage` 有网页登录令牌时实时调 `/api/user/self`，解析 `quota`/`used_quota` 按 `500000 quota = $1`（new-api 惯例常量，12ZX 未实测换算）显示公益余额与已用；有主站 Cookie 时同时显示算力；只有 Cookie 时走主站用户信息；都失败时返回明确原因，不再「暂无额度数据」。
- 三个插件选项（默认开，中文名）：「自动更新余额」控制额度实时刷新；「自动更新APIkey」在签到/额度/模型列表遇 key 过期或 401 时自动续期/新建并保存替换 key；「自动续期余额」控制签到末尾公益余额续期 24 小时，签到结果明确报告成功/失败/需人机验证手动续，并显示接口返回的最近一批额度到期时间。余额续期接口仍为推断、可能需人机验证，失败时去 api.12zx.net 令牌管理手动点续期。

## [0.1.4] - 2026-12-22

### Added

- 登录表单加「主站 Cookie（选填）」字段：第一框填网页登录令牌/PAT/sk-（自动识别不变），第二框选填 www.12zx.net 主站 Cookie（只粘 session-token 值自动补前缀），两份凭证合并保存，补 Cookie 不覆盖已抓的推理 key 与网页登录令牌；Cookie 会先验证，失效时明确报错（可清空选填框只登录推理）。此前单框登录后签到提示补 Cookie 却无处可填。

## [0.1.3] - 2026-12-22

### Fixed

- 面板 `sk-` 令牌过期时间固定 24 小时（公益站固定，最多 3 个启用令牌），过期后网页登录令牌登录报「没有启用且未过期的 sk- 令牌」。现列表无可用令牌时先尝试续期已有过期令牌（推断候选 `POST /api/token/{id}/renew` 等），续期失败（含需人机验证）再自动 `POST /api/token` 新建一个（name `magpie-12zx`，不传 `expired_time` 让服务端固定 24 小时）；签到时同样刷新已存令牌，结果消息说明续期/新建/需人机验证手动续。新建与续期接口为推断，未实测。余额续期候选路径扩充，人机验证时明确提示手动续。

## [0.1.2] - 2026-12-22

### Fixed

- 网页登录令牌登录失败：api 面板 `GET /api/token?p=0` 返回的 `key` 是不带 `sk-` 前缀的裸密钥，旧版按 `sk-` 前缀过滤导致全部被丢弃。现接受裸 key 并自动补 `sk-` 前缀；只选 `status===1` 且未过期（`expired_time`）的令牌。
- Bearer 直接调令牌列表被拒时，先 `GET /api/user/self` 取用户 id，再带 `New-Api-User` 头重试（new-api 系面板惯例），PAT 与网页登录令牌都兼容。
- 登录错误区分「令牌无效/已过期」与「面板上没有启用且未过期的 sk- 令牌」（提示去令牌管理新建或启用）。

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
