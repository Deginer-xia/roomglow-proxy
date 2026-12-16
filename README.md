# RoomGlow SenseNova 后端代理

Key 只放平台环境变量 `SENSENOVA_API_KEY`，不进代码/仓库/聊天。

## 接口
- `GET /health` → `{ok, keyConfigured}`
- `POST /api/edit` body `{prompt, image: "data:image/jpeg;base64,...", deviceId}`，头 `X-Device-Id` 可选
  → `{url, remainingToday}`；限流：同 IP+设备 3 次/天（`PER_DEVICE_PER_DAY`），全局 60 次/天熔断（`GLOBAL_PER_DAY`），请求体 ≤6MB。
- CORS 只放行 muse.ai、空间沙箱 Origin null、localhost。

## 部署（Railway，已有账号 Limited Trial）
1. railway.app 登录（GitHub Deginer-xia）→ New Project → Deploy from GitHub repo 或 Empty Project 后用 CLI `railway up`。
2. Variables 里填 `SENSENOVA_API_KEY`（用户自己填）。
3. Settings → Networking → Generate Domain，拿到 `https://xxx.up.railway.app`。
4. 把域名发 Muse，接入 RoomGlow 自动路线第一位（免费体验），填自己 Key 仍优先不限次。

注意：试用 $5/30 天，未绑卡；用量低（图片代理只转发）够比赛周。到期前决定续费或迁移。
