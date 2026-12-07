# ThermalSim 数值交换契约 v1

本契约把“物理输入”“初值预测”“求解后的数值参考解”分开管理。一个模型输出可以进入 CFD 初始化；只有实际求解和检查的结果才能进入数值参考数据集。

## 1. 身份、存储和版本

| 路径 | 内容 | 写入原则 |
|---|---|---|
| `.thermal/acceleration/settings.json` | 归档、网格复用和初始化策略 | 版本校验，原子替换；对后续准备生效 |
| `.thermal/acceleration/snapshots/<id>/` | 字段、摘要、完整性清单、原始 Case 文件 | 临时目录写完后发布；同一 ID 不覆盖；读取时校验哈希 |
| `.thermal/acceleration/exports/<id>/manifest.json` | 明确的训练／验证样本清单 | 独立目录；样本复制及哈希绑定 |
| `.thermal/acceleration/models/<id>/versions/<version>/` | 模型结构、权重、验证报告 | 不可变版本；仅独立验证通过的版本可活动 |
| `.thermal/acceleration/model-jobs/<id>/` | 输入、进度、日志和输出 | 每次作业独立；取消不发布新的成功版本 |
| `.thermal/acceleration/kpi-history/<familyHash>/` | warning-free 标量指标 | 内容摘要；用于排名，不能冒充本轮求解 |
| `.thermal/acceleration/benchmarks/<id>.json` | 成对性能证据 | 逐阶段保存；保留失败和回退 |
| `cases/<case>/.thermal/initialization.json` | 本次实际采用的初始化策略 | 在输入封存前生成；封存后禁止更换初值 |
| `cases/<case>/.thermal/cad-source.json` | 生成时 STEP 身份 | 划网前后与归档前核对；路径相同不等于内容相同 |
| `cases/<case>/.thermal/run-inputs.json` | 求解启动前的 runId 与输入摘要 | 与归档时输入摘要比较；求解后的改动不能重新解释旧输出 |

`schemaVersion=1` 是交换格式版本。未知版本拒绝读取，不自动猜测字段意义。现有 `SimulationSpec` 的 `schemaVersion="0.1"` 保持原契约，新增运行策略保存在项目加速设置中。旧的拓扑研究通过独立的旧格式校验分支读取；冻结证据不被静默改写。

公开 JSON Schema 位于 `schemas/`。运行 `npm run contracts:check` 检查生成文件一致性。JSON Schema 检查结构；`contracts.ts` 及 Python worker 继续检查数组长度、cell ordering、字段量纲、适用域、哈希、数据分组和质量证据。

## 2. 单位与数组布局

| 字段 | 单位／分量 | 数组长度 |
|---|---|---|
| `centersM` | m，`x0,y0,z0,x1,y1,z1,…` | `3 × cellCount` |
| `volumesM3` | m³，严格为正 | `cellCount` |
| `T` | K，标量；UI 仍显示 °C | `cellCount` |
| `U` | m/s，`ux0,uy0,uz0,…` | `3 × cellCount` |
| `p` | Pa，绝对压力 | `cellCount` |
| `p_rgh` | Pa，减去静水项后的压力；可为负 | `cellCount` |
| `h` | m²/s²，比焓 | `cellCount` |
| `rho` | kg/m³ | `cellCount` |
| `k` | m²/s²，湍动能 | `cellCount` |
| `omega` | 1/s | `cellCount` |
| `nut` | m²/s | `cellCount` |
| `alphat` | kg/(m·s)，当前压缩性热模型约定 | `cellCount` |

每个字段必须包含 `components`、OpenFOAM 七维 `dimensions` 和 `values`。禁止 NaN／Infinity。`T/p/rho/omega` 要求正值；湍动能和扩散量不得为负。固体区域没有 U／p；训练布局按区域物理类型选择字段。当前训练接口消费 T／U／p／p_rgh；其余归档字段供追溯和后续扩展。

## 3. 质量与初始化状态

| 状态 | 可做什么 | 不可替代的步骤 |
|---|---|---|
| `reference` 且 `eligibleForTraining=true` | 用作数值参考标签或历史初值 | 仍需按相同物理、几何和网格契约检查目标 |
| `warning` | 查看、诊断、留存受限结果 | 不进入默认参考训练集 |
| `rejected` | 诊断失败原因 | 不进入默认参考训练集 |
| 预测 `accepted=true` | 按契约作为初猜 | 目标 CFD 的压力／能量迭代、守恒和结果验证 |
| 初始化 `accepted=false` | 已回退标准初值，保留原因 | 不能计作模型成功或性能加速样本 |
| 模型 `untrained/trained` | 管理、继续训练或验证 | 独立验证通过才可启用 |
| 模型 `validated` | 在明确适用域内推理 | 不代表其他几何、流态或物性范围准确 |

`fresh` 使用标准初值；`history` 从数值快照生成初值；`model` 使用已验证模型。热启动保留目标边界定义，并对 `$internalField` 引用做处理，防止内部场变化间接改变入口／壁面值。`p_rgh` 按目标压力、密度、重力重建；`phi/h/rho` 由正常求解器重新生成。异网格插值只是初猜，不能跳过离散守恒求解。

本地 `resume` 当前明确返回不支持原因；它不能通过换成 `history` 来冒充时间一致的续算。标准初值备份带有 metadata 和文件哈希。第二次初始化或失败回退必须恢复这份备份，不能把之前的 warm 场当成 fresh。

## 4. 训练分组与模型适用域

`trajectoryId` 表示整条优化或参数研究；`familyId` 表示有明确工程意义的设计族。自动 Study 保存自己的轨迹 ID。训练与验证按整个分组拆分，同组样本不得同时进入两边。默认设计族标签较保守。自定义设计族必须在采集与推理中明确一致，不能为了通过检查而自动冒用模型族。

归档的物理参数只来自启动前封存的 Case 工况；兼容参数 `CaptureSnapshotOptions.parameters` 必须与自动提取的完整参数集合完全相同。快照身份排除设计族、轨迹、质量注释及成本；相同原生运行／终态字段重复采集时不能通过换标签生成第二份训练样本。旧归档在导出时也重新核对封存工况、原生场和运行身份。

训练清单每行以 `nativePath` 绑定可移植的原生 Case 证据目录。Python worker 与桌面导出分别检查输入封存、网格及终态字段，拒绝同一运行或同一网格数值场跨训练／验证集。清单给出的 `familyId` 和 `trajectoryId` 均须与归档一致。旧文件不改写；完整封存的旧快照通过重新导出补齐证据，缺少封存的旧历史不能进入训练。

POD 绑定完整网格身份、单元顺序、区域、中心与体积。DeepONet 还检查参数范围、区域模式和几何描述覆盖。没有纳入训练特征的数值边界条件必须在训练集中固定，并在推理时继续匹配。材料、流态、界面和热面位置的改变必须能够被契约识别。端口的坐标、直径、法向、所属实体及流体材料属于固定物理族约束；自定义 `familyId` 不能绕过这些条件。

可验证的 `cadPatch` 几何语义可用于消除新 UUID 带来的无意义差异；其来源 STEP、实际测量、区域、物理矩形和面积仍须核对。不同热源位置、不同区域或无法确认的重映射不会因字段名相同而混为同一物理族。

模型文件、权重文件、训练集、验证报告和活动版本相互绑定。外部 provider 也必须返回这些身份。服务失联、超时、身份不匹配、字段不合格或输入越界时返回标准初始化，记录可读原因。

## 5. 性能证据

加速结论使用同一物理设置、相同求解要求和成对终态检查。每次计入几何／Case 准备、网格、初始化、映射／推理、求解、验证、指标与归档。报告包含全部配对的成功／失败状态；只保留成功最快的一次不构成验收。

基准将 Case 输出、优化目标及限制项对应的必测指标保存为 `requiredMetrics`；存在流量入口时要求压降。要求的温度、压降或其他指标在任一侧缺失或非有限值时，该配对不能通过；两侧同时缺压降也不能通过。纯导热 Case 没有压降输出、目标、限制及流量入口时不要求压降。旧基准缺少指标契约时仍可查看，但不能重新计算为通过。

至少三对可比结果才形成通过的性能结论。记录硬件、Node、求解器、模型版本和迭代数。总耗时中位数降低且终态差异满足约定后，才报告净收益。训练成本与本次首次历史参考场的完整建库成本分别列出，回本次数按 `ceil((trainingTime + historyBootstrapTime) / 每次节省时间)` 计算；已计入第一条 fresh 的建库耗时不会重复加入六次运行的总支出。另保留仅训练成本的回本指标。若直接指定外部已有历史库，历史建库成本未知，不能把未记录的成本理解为免费。若总耗时没有下降，不报告正收益。该基准只覆盖实际测试的工况和网格。
