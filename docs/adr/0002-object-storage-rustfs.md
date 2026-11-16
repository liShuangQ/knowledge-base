# ADR-0002：本地对象存储由 MinIO 更换为 RustFS

- **状态**：已接受（2026-11-16，Step 1 期间，人工指令）
- **决策人**：项目负责人（会话中明确指令："minio 换成 rustfs"）
- **修订**：部分修订 ADR-0001 技术基线中「对象存储 = 本地 MinIO」一项；其余选型不变

## 背景

ADR-0001 将本地对象存储选为 MinIO。实施计划 §3 允许在 Step 0/1 通过 ADR 修改技术选型，
Step 1 尚无业务代码依赖对象存储（首个真实使用在 Step 3 的不可变原文写入），替换成本最低。

## 决策

本地开发与试点环境的对象存储使用 **RustFS**（固定镜像 tag `rustfs/rustfs:1.0.6`）：

| 项 | 内容 |
|---|---|
| 镜像 | `rustfs/rustfs:1.0.6`（Docker Hub；arm64/amd64 多架构） |
| 端口 | 9000 = S3 API；9001 = Web 控制台 |
| 凭据 | `RUSTFS_ACCESS_KEY` / `RUSTFS_SECRET_KEY` 环境变量 |
| 健康 | S3 端口 `GET /health`（官方 compose 同款探针） |
| 部署形态 | 单节点单盘（SNSD，`RUSTFS_VOLUMES=/data`），容器以非 root `10001:10001` 运行 |
| 卷权限 | 命名卷需一次性 `chown 10001:10001`（compose 内 init 服务完成） |

### 理由

1. **人工决策**：项目负责人直接指令（2026-11-16）。
2. **许可证**：RustFS 为 Apache-2.0，规避 MinIO AGPL v3 在企业商业化场景的合规顾虑。
3. **接口不受影响**：RustFS 兼容 S3 API，"生产可替换任意 S3 兼容存储"的边界保持不变；
   应用侧统一通过 `S3_ENDPOINT` + S3 API 访问，不绑定 RustFS 专有特性。
4. **运维面**：内置控制台、健康端点、非 root 运行，满足试点基线要求。

### 与实施计划的衔接

- 实施计划 §3 技术基线表「对象存储」行同步更新为「本地 RustFS（ADR-0002），生产 S3 兼容」。
- Step 1 验收语义不变：`make health` 仍要求「PostgreSQL / OpenSearch / 对象存储 / API 均 healthy」，
  输出中的对象存储服务名为 `rustfs`。

## 后果

- **正**：许可证风险消除；内存占用与启动速度优于 MinIO；S3 兼容层保持生产可替换性。
- **负/注意**：
  - RustFS 1.x 生态较 MinIO 年轻，S3 特性覆盖以官方兼容矩阵为准；Step 3 写入不可变原文、
    Step 7 页面图片服务等使用的是基础 S3 操作（PUT/GET/DELETE），风险可控。
  - 镜像以非 root（10001）运行，命名卷需要权限修正 init 步骤（已纳入 compose）。
  - 健康检查端点从 MinIO 专有的 `/minio/health/live` 改为 RustFS 的 `/health`。
- **回滚**：如试点中发现兼容性问题，经新 ADR 可回退 MinIO（compose 单服务替换，无数据迁移负担——
  试点阶段对象为可重建的派生物与原文副本）。
