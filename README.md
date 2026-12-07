# ThermalSim (`tsim`)

**English** · [中文说明](#中文说明)

ThermalSim is a local-first desktop application for thermal engineers. It turns a
natural-language request into a validated **ESI OpenFOAM conjugate heat transfer**
case: import a STEP assembly or describe a parametric shape, review the generated
simulation spec, mesh, solve, verify against checks, and read the results — with an
embedded agent (Pi) that has domain tools and explicit human approval gates.

> **Status:** research / engineering prototype (`0.2.0-rc.4`). It is not a certified
> solver and does not replace engineering judgement. Review every result before use.

---

## What it does

| Area | Capability |
| --- | --- |
| Geometry | STEP import and native OCCT inspection, bodies/faces, repair candidates with approval, parametric plate/pin-fin shapes |
| Specification | TypeBox schema + cross-reference and physics-consistency validation; units in field names |
| Meshing | Box grid, Gmsh tetrahedra, conformal multi-region partition, strict `checkMesh` retry, resource estimates |
| Solving | ESI OpenFOAM v2512 `chtMultiRegionSimpleFoam` (laminar, k-ω SST), natural convection, fvDOM radiation |
| Mechanics | CalculiX warpage and stress (elastic, plasticity, creep, cycles) |
| Estimation | 1D thermal-network hand estimate shown next to every run |
| Verification | Energy balance, mesh quality, convergence, analytical/correlation references, acceptance bands |
| Studies | Mesh studies, material comparison, guided optimisation, topology (CNC cold-plate) candidates |
| Reporting | In-app results, contour surfaces, HTML/PDF report with citable numbers, case export |
| Cloud (optional) | Colab CPU jobs, manual cloud solve package, review-grid checkpoints |
| Agent | Pi with ~20 thermal tools, run gates, per-project sessions, user-confirmed model settings |

Everything runs from **one folder** (`THERMAL_HOME`): runtimes, settings, AI
configuration and projects. The app writes nowhere else and sends no telemetry.

## Requirements

- **macOS 14+ on Apple Silicon** (primary target) or **Ubuntu 24.04 arm64** (tested)
- **Node.js ≥ 22.19** (24 recommended) and npm
- 32 GB RAM recommended (16 GB is enough for the tutorials and small parts)
- Third-party runtimes (OpenFOAM, gmsh + OpenCASCADE, CPython, CalculiX) are pinned
  and installed by `scripts/setup/setup-runtime.sh` — see `requirements.md`

## Quick start

```bash
npm ci                 # .npmrc sets ignore-scripts=true on purpose
npm run typecheck      # tsc --noEmit
npm run check          # 135 offline self-checks
npm run build:app      # bundles src/ into dist/app
npm start              # build + launch Electron
```

First run:

1. Install the simulation runtimes into the app folder:
   `scripts/setup/setup-runtime.sh .thermal-home`
2. Open **Settings → AI model** and configure your own provider and API key
   (no key is stored in this repository).
3. Pick a tutorial or import a STEP file.

`npm start` launches Electron; the app entry is `dist/app/main.mjs`, built from
`src/` by `scripts/build-app.ts` (so `dist/` is not committed).

## Repository layout

| Path | Contents |
| --- | --- |
| `src/app/` | Electron main process, preload, React renderer (chat, spec review, vtk.js viewer, settings) |
| `src/engine/` | Case templates, local engine, meshing, OpenFOAM/CalculiX drivers, readers, studies |
| `src/agent/` | Pi tools, extension with run gates, session setup, system prompt |
| `src/spec/` | Simulation spec schema, validation, bodies, materials |
| `src/workflow/`, `src/report/`, `src/collaboration/`, `src/documents/` | Stage tracking, reports, ChatGPT handoff, attachment parsing |
| `scripts/` | Build, 100+ test entry points, offline checks, runtime setup, GUI smoke tests |
| `schemas/` | Versioned JSON Schemas for field data and provenance |
| `examples/`, `tutorials/`, `skills/` | Example specs, guided tutorials, built-in agent skills |
| `docs/` | Architecture, data contracts, acceleration models, cloud notebooks, full manual |
| `qa/acceptance.json` | Release acceptance bands and thresholds |

## Documentation

- [Full manual (English)](docs/README-full.md) — every screen, tool and workflow
- [Architecture](docs/architecture.md) · [Data contracts](docs/data-contracts.md)
- [Acceleration models](docs/acceleration-models.md) · [Topology optimisation](docs/topology-optimisation.md)
- [ChatGPT collaboration](docs/chatgpt.md) · [Graded spreader](docs/graded-spreader.md)
- [Cloud solve notebook](docs/cloud-solve-colab.ipynb) · [Review grid notebook](docs/review-grid-colab.ipynb)
- [Roadmap](ROADMAP.md) · [Requirements](requirements.md) · [Agent skills](skills/README.md)

## Testing

```bash
npm run check            # offline, no solver, no network
npm run typecheck
npm run test:app-commands
```

The remaining groups (`test:cad`, `test:mesh-*`, `test:cloud*`, `test:topology*`,
`test:p0-p3:native`, `test:gui`, …) need the native runtimes, a
`THERMAL_HOME` with installed toolchains, and — for CAD flows — your own STEP
fixtures. Tests that depend on a specific customer part or its archived
measurements are not part of this repository.

## Data and privacy

This public repository contains **code and generic documentation only**:

- no API keys, tokens, credentials or user configuration
- no user projects, sessions, simulation cases, meshes, result fields or exports
- no STEP/STL/CAD models — bring your own geometry
- no measured presets, QA artifacts or acceptance receipts from a real part
- no absolute paths, machine names or account identifiers

Runtime data lives under `THERMAL_HOME` (`.thermal-home/` by default) and is
git-ignored. If you publish results, check the source model and case data first.

## License

No license has been chosen yet, so all rights are reserved by the author. Open an
issue if you need a license for reuse; a permissive license should be added before
external contributions are accepted.

---

## 中文说明

ThermalSim 是一个本地优先的热设计桌面应用。它把一句自然语言需求变成经过校验的
**ESI OpenFOAM 共轭传热** 算例：导入 STEP 装配体或描述参数化几何，审查生成的仿真
规格，划网、求解、按检查项验证，再查看结果。应用内嵌 Pi 智能体，配备约 20 个领域
工具，并在关键动作前设置人工确认门。

> **状态：** 研究与工程原型（`0.2.0-rc.4`），不是经认证的求解器，也不能替代工程判断。
> 任何结果投入使用前都需要复核。

### 功能概览

| 方面 | 能力 |
| --- | --- |
| 几何 | STEP 导入与原生 OCCT 检查、实体/面识别、修复候选与确认、参数化平板与针肋冷板 |
| 规格 | TypeBox Schema + 交叉引用与物理一致性校验；单位写入字段名 |
| 划网 | 盒式网格、Gmsh 四面体、共形多区域划分、严格 `checkMesh` 重试、资源估算 |
| 求解 | ESI OpenFOAM v2512 `chtMultiRegionSimpleFoam`（层流、k-ω SST）、自然对流、fvDOM 辐射 |
| 力学 | CalculiX 翘曲与应力（弹性、塑性、蠕变、循环） |
| 估算 | 一维热网络手算，与每次求解并列对比 |
| 验证 | 能量守恒、网格质量、收敛、解析/经验关联式对照、验收区间 |
| 研究 | 网格无关性、材料对比、引导式优化、CNC 冷板拓扑候选 |
| 报告 | 应用内结果、等值面、可引用数值的 HTML/PDF 报告、算例导出 |
| 云端（可选） | Colab CPU 作业、手工云求解包、复核网格检查点 |
| 智能体 | Pi + 领域工具、运行闸门、按项目隔离会话、用户确认的模型设置 |

所有内容都放在 **一个文件夹**（`THERMAL_HOME`）里：运行时、设置、AI 配置和项目。
应用不写其他位置，也不上报遥测。

### 环境要求

- **macOS 14+ Apple Silicon**（主要目标）或 **Ubuntu 24.04 arm64**（已验证）
- **Node.js ≥ 22.19**（推荐 24）与 npm
- 建议 32 GB 内存（教程与小零件 16 GB 够用）
- 第三方运行时（OpenFOAM、gmsh + OpenCASCADE、CPython、CalculiX）由
  `scripts/setup/setup-runtime.sh` 按固定版本与校验和安装，详见 `requirements.md`

### 快速开始

```bash
npm ci                 # .npmrc 故意设置 ignore-scripts=true
npm run typecheck
npm run check          # 135 项离线自检
npm run build:app      # 将 src/ 打包到 dist/app
npm start              # 构建并启动 Electron
```

首次使用：

1. 安装运行时：`scripts/setup/setup-runtime.sh .thermal-home`
2. 打开 **设置 → AI 模型**，配置你自己的供应商与 API Key（仓库中不含任何密钥）
3. 选择教程或导入你的 STEP 文件

### 目录结构

| 路径 | 内容 |
| --- | --- |
| `src/app/` | Electron 主进程、preload、React 渲染层（对话、规格审查、vtk.js 查看器、设置） |
| `src/engine/` | 算例模板、本地引擎、划网、OpenFOAM/CalculiX 驱动、结果读取、研究 |
| `src/agent/` | Pi 工具、运行闸门、会话、系统提示词 |
| `src/spec/` | 仿真规格 Schema、校验、实体与材料 |
| `src/workflow/`、`src/report/`、`src/collaboration/`、`src/documents/` | 阶段跟踪、报告、ChatGPT 协作、附件解析 |
| `scripts/` | 构建、100+ 测试入口、离线自检、运行时安装、GUI 冒烟测试 |
| `schemas/` | 场数据与溯源的版本化 JSON Schema |
| `examples/`、`tutorials/`、`skills/` | 示例规格、分步教程、内置技能 |
| `docs/` | 架构、数据契约、加速模型、云求解 notebook、完整手册 |
| `qa/acceptance.json` | 发布验收区间与阈值 |

### 文档

- [完整手册（英文）](docs/README-full.md)
- [架构](docs/architecture.md) · [数据契约](docs/data-contracts.md)
- [加速模型](docs/acceleration-models.md) · [拓扑优化](docs/topology-optimisation.md)
- [ChatGPT 协作](docs/chatgpt.md) · [梯度均热板](docs/graded-spreader.md)
- [路线图](ROADMAP.md) · [需求](requirements.md) · [技能说明](skills/README.md)

### 测试

```bash
npm run check            # 离线自检，不启动求解器、不联网
npm run typecheck
npm run test:app-commands
```

其余分组（`test:cad`、`test:mesh-*`、`test:cloud*`、`test:topology*`、
`test:p0-p3:native`、`test:gui` 等）需要原生运行时、安装好工具链的
`THERMAL_HOME`，以及用于 CAD 流程的**你自己的** STEP 样例。依赖特定客户零件或
其存档测量数据的测试不在本仓库内。

### 数据与隐私

本公开仓库只包含**代码与通用文档**：

- 不含任何 API Key、令牌、凭据或用户配置
- 不含用户项目、会话、仿真算例、网格、结果场或导出文件
- 不含 STEP/STL/CAD 模型——请自带几何
- 不含真实零件的测量预置、QA 产物或验收回执
- 不含本机绝对路径、机器名或账号标识

运行时数据位于 `THERMAL_HOME`（默认 `.thermal-home/`），已被 git 忽略。
若要公开结果，请先确认源模型与算例数据是否可以公开。

### 许可

目前尚未选择许可证，版权归作者所有。如需复用，请提交 issue 商议；在接收外部贡献
之前应先补充一份宽松许可证。
