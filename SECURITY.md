---
AIGC:
    Label: "1"
    ContentProducer: 001191440300708461136T1XGW3
    ProduceID: 3e23498b9932de249e043310a456e3f1_89089178fc5011f1912d5254009b0b6d
    ReservedCode1: TozaTx5EV30Ll/nuXU0aulnl2hAbYEU4TZd8m/ArJ6CFfUNSFmSsYquQySKTUMxWu7PxtONNO/ugcBZsrfeAZreOMdLgvUEX4VotivXnQIOUb2b8eXL8gkZ+9+d34B1kRN3t1/HTVk8anTZDcSVUvYH4/zd2aDlWNEyiWhlrNND0WXx/Xzg12rKNZ6U=
    ContentPropagator: 001191440300708461136T1XGW3
    PropagateID: 3e23498b9932de249e043310a456e3f1_89089178fc5011f1912d5254009b0b6d
    ReservedCode2: TozaTx5EV30Ll/nuXU0aulnl2hAbYEU4TZd8m/ArJ6CFfUNSFmSsYquQySKTUMxWu7PxtONNO/ugcBZsrfeAZreOMdLgvUEX4VotivXnQIOUb2b8eXL8gkZ+9+d34B1kRN3t1/HTVk8anTZDcSVUvYH4/zd2aDlWNEyiWhlrNND0WXx/Xzg12rKNZ6U=
---

# 安全说明

## 报告问题

发现安全漏洞请通过仓库 Issue 私密反馈或仓库所有者邮箱联系，不要公开提交可利用细节。

## 部署者须知

1. `SESSION_SECRET` 必须设置为足够的随机串（建议 64 位十六进制），否则会退回源码中的开发默认值。
2. `PLATFORM_ADMIN_PASSWORD` 只通过 `wrangler secret` 配置，不要写进 `wrangler.jsonc`、`.dev.vars.example` 或任何提交内容。
3. 邮件通道的账号密码同理走 secret；`MAIL_ACCOUNT_ID` 等非敏感标识可留在 vars。
4. 节点密码仅存加盐哈希，平台无法反推；不要把节点密码用于其它系统。
5. 本仓库不含任何线上环境的真实凭据、KV namespace id 或账号信息，镜像部署前请自行创建资源并替换占位值。
*（内容由AI生成，仅供参考）*
