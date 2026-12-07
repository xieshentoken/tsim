# ThermalSim: POD、DeepONet 与外部场预测服务

这组模块实现可训练、可验证的场代理模型。输出用于**稳态初始场**，随后仍需 OpenFOAM 迭代及质量/能量/性能检查。没有随分发包附带工业冷板预训练模型。新建模型状态为 `untrained`，没有独立验证通过的版本就拒绝推理。

## 1. 已实现的计算方法

| 方法 | 实现 | 适用边界 |
|---|---|---|
| POD | 对多区域体场作体积加权 SVD；按字段尺度归一化；均值与温度参考/显式 lifting；按参数回归模态系数 | 同一 meshHash、cell ordering、几何坐标和体积；这是非侵入式参数代理，不是完整 Navier–Stokes Galerkin ROM |
| DeepONet | NumPy 实现并训练 branch/trunk 两支网络；branch 编码参数、各区域体积分布的体素函数、几何尺寸/质心；trunk 编码坐标、Fourier坐标特征、到各区域点云的距离；latent 内积输出场 | 同一物理模型和区域模式、已验证设计族及参数/几何描述覆盖内；有限体素描述会丢失很细的几何细节 |
| PhysicsNeMo 服务适配 | 版本化 HTTPS JSON 协议、取消/超时、模型与数据SHA/验证ID核对、字段单位/形状验证；附可运行的 CPU 协议服务与已导出 TorchScript 模型服务 | 不下载 DoMINO、不声称汽车模型可直接预测 CHT；NVIDIA/PyTorch 训练环境和实际导出模型由部署方提供 |

DeepONet 的两支网络均参与反向传播训练，使用 Adam 和体积权重损失。它并非仅以坐标拟合一个固定场的 MLP，也不是已经训练完成的通用冷板神经算子。CPU 版本依赖 NumPy/SciPy，默认复用应用的数值运行时；可用 `THERMAL_ACCELERATION_PYTHON` 指定独立解释器。主 Electron 进程只管理任务、日志与模型身份，不执行训练。

## 2. 从已有合格仿真数据训练

应用先通过 `exportTrainingDataset()` 导出样本与 `manifestPath`。该路径直接传给 `trainAccelerationModel()`，无需手工拼接大数组：

```ts
const exported = await exportTrainingDataset(projectDir, {
  snapshotIds, validationTrajectoryIds: ["heldout-trajectory"],
  modelId: "coldplate-temperature", kind: "pod", fieldNames: ["T"]
});
const trained = await trainAccelerationModel(projectDir, {
  manifestFile: exported.manifestPath,
  settings: {
    reference: { temperatureParameter: "/boundaries/0/condition/temperatureC", temperatureUnit: "C" },
    validationThresholds: { T: { maxAbs: 0.5 } },
    options: { energyRetention: 0.9999, maxModes: 40, regressionDegree: 1 }
  },
  signal, onProgress
});
```

示例中的温度参数路径必须替换为实际导出中存在的参数。省略 `reference` 时仍会做数据均值中心化。显式非均匀 lifting 可通过每个 region 的 `lifting[field]` 平铺数组传入，并在 `reference.liftingFields` 中声明；所有训练、验证和推理样本都必须提供同一 lifting 约定。当前桌面默认交换接口使用标量温度参考；显式 lifting 是 Python CLI 的进阶接口。预测只提供内部单元场，**新工况的边界字典由初始化模块保留**。

训练 manifest 的主要字段：

```json
{
  "schemaVersion": 1,
  "modelId": "coldplate-fields",
  "kind": "neural-field",
  "groupBy": "trajectoryId",
  "parameterNames": ["/heatSources/0/powerW", "/boundaries/0/condition/flow/litersPerMin"],
  "fieldNames": ["T", "U", "p"],
  "samples": [
    {"path": "train-a.json", "nativePath": "sources/train-a", "split": "train"},
    {"path": "train-b.json", "nativePath": "sources/train-b", "split": "train"},
    {"path": "heldout.json", "nativePath": "sources/heldout", "split": "validation"}
  ],
  "validationThresholds": {"T": {"maxAbs": 0.5}, "U": {"maxAbs": 0.05}, "p": {"maxAbs": 50}},
  "options": {"epochs": 400, "hiddenWidth": 32, "latentWidth": 16, "maxCellsPerSample": 4096}
}
```

至少需要两份训练快照和一份独立验证快照。按 `groupBy` 选择整条轨迹或整个家族留出；同一个分组不能同时进入训练和验证，也不能把同一文件改名后重复计数。快照必须为合格全阶解，`eligibleForTraining=true`、`grade=reference`、`state=converged`，且三个必要质量检查通过、没有 warning/fail。导出 manifest 中声明的样本 SHA 必须与文件内容一致。实际准确度由留出数据决定，训练损失下降不替代验证。

每行 `nativePath` 指向同次运行的原生 Case 证据目录，包含已封存的输入、`.thermal/case.json`、`mesh.json`、`run.json`、`run-inputs.json` 和终态数值场。导出自动复制这些证据；桌面与直接 Python CLI 都重新校验启动输入摘要、网格及数值标签，并从原生工况读取物理参数。旧快照及旧运行仍可查看；有完整启动封存的旧快照可重新导出，补齐清单中的 `nativePath`。缺少启动封存的历史结果不能补签为训练真值。更换文件名、快照 ID、时间、成本、设计族或轨迹均不能把相同运行或相同数值场变成独立训练／验证数据。两种分组标签如在清单中提供，必须同时符合快照来源。

未加入 `parameterNames` 或温度参考的数值参数必须在训练和验证数据中固定。模型记录这些固定边界值；推理时改变固定值或参数键集合会触发 OOD。不能通过省略流量、出口压力等特征来跳过适用域检查。若训练快照使用了自定义 `familyId`，模型初始化需显式使用相同家族标签（`initialization: {kind:"model",modelId,familyId}` 或 case 的 `dataset-context.json`）；程序不自动借用模型家族标签来放宽 OOD。

| 配置 | POD | DeepONet |
|---|---|---|
| 数学规模 | `maxModes`、`energyRetention` | `hiddenWidth`、`latentWidth`、`voxelBins` |
| 拟合 | `regressionDegree` 1或2、`ridge`、`fieldScales` | `epochs`、`batchSize`、`learningRate`、`seed` |
| 数据预算 | `maxDatasetBytes`（默认512MiB，含JSON及原生证据文件） | 同左，另有`maxCellsPerSample` |
| 适用域 | 相同网格、参数范围、物理签名和家族 | 参数范围、物理签名/家族、几何描述范围及`geometryMargin` |

默认独立验证 maxAbs 阈值为 T=1K、U=0.1m/s、p/p_rgh=100Pa。它们只是初始场代理的默认验收参数，不是冷板最终工程精度承诺。可按任务配置各字段 `maxAbs`、`volumeWeightedRmse`、`relativeL2`。若预测绝对压力，只用相对于101325Pa的相对误差可能掩盖压降误差，应保留 Pa 绝对阈值并另核 Δp。

CLI：

```bash
python3 -I -B src/engine/acceleration/py/cli.py train --manifest training.json --model-dir new-model --output train-result.json
python3 -I -B src/engine/acceleration/py/cli.py validate --manifest validation.json --model-dir new-model --output validation-result.json
python3 -I -B src/engine/acceleration/py/cli.py infer --target target.json --model-dir new-model --output prediction.json
```

CLI 的验证命令输出独立报告；应用API将报告追加登记并更新活动版本状态。CLI推理可用 `--validation REPORT` 指定追加报告。模型目录必须是新空目录，禁止训练过程覆盖已有权重。

## 3. 初始化、注册表和失败行为

`predictAccelerationModel(projectDir, modelId, target, {signal})` 返回统一 `FieldPrediction`：逐region 的 SI `T/U/p/p_rgh` 字段、目标meshHash/physicsSignature、模型SHA、训练数据哈希、validationId。T单位K，U单位m/s，p单位Pa。`tryPredictAccelerationModel()` 在失败或越界时返回 `accepted:false, fallback:"standard"`；取消任务则继续传播取消信号。

模型在 `.thermal/acceleration/models/<id>/versions/<version>` 内保存不可覆盖的权重/元数据。验证报告追加保存；注册表核对权重、元数据和验证报告hash。模型版本只在分组留出验证通过后激活。适用域之外、网格顺序不符、权重被修改、服务返回错误版本、训练中止时均不会把预测标成工程解。

如果后续独立验证失败，活动版本会被撤销。数据源、模型参数、阈值和失效原因均可追踪。运行日志位于 `model-jobs/<jobId>/worker.log`；默认训练超时30分钟、推理/验证5分钟，调用者可明确调整预算。

## 4. PhysicsNeMo 外部服务协议

先部署服务，再显式调用 `configurePhysicsNeMoProvider(projectDir, modelId, {endpoint, tokenEnvironment})`。此配置绑定当前已经验证的模型版本；切换版本后必须重新配置。未配置时不向任何服务发送几何或场。凭证仅从指定环境变量读取，不保存到项目JSON。

`POST /v1/predict` 请求：

```json
{
  "schemaVersion": 1, "operation": "infer",
  "model": {"modelId": "...", "modelVersion": "...", "modelSha256": "...", "trainingDatasetHash": "...", "validationId": "..."},
  "target": {"schemaVersion": 1, "meshHash": "...", "physicsSignature": "...", "geometrySignature": "...", "familyId": "...", "parameters": {}, "regions": []}
}
```

成功返回统一 `FieldPrediction`；越界返回 `{schemaVersion:1,accepted:false,fallback:"standard",reasons:[...]}`。HTTPS为默认要求，HTTP仅允许本地回环地址；不接受重定向。响应预算512MiB，超时/取消会中止请求。返回数组必须按目标单元顺序排列；不能只返回渲染表面的温度颜色。

可直接运行的 CPU 协议服务：

```bash
python3 -I -B src/engine/acceleration/py/physicsnemo_service.py --model-dir MODEL --backend numpy --port 8788
```

重新验证后，服务启动参数增加 `--validation MODEL/validations/REPORT.json`，使用注册表中活动版本的 `validationFile`。客户端要求服务返回当前 `validationId`，旧报告不能冒充新验证结果。

这个 `numpy` 模式用于验证本应用的完整远端协议，明确不是 NVIDIA GPU 推理。真实 NVIDIA/PyTorch 部署可使用 `--backend torchscript --device cuda:0`。它要求已训练并导出的每区域算子 `(branch,trunk) -> normalizedFields`、元数据中的 `torchScriptArtifacts` 文件与SHA绑定、对应的归一化数组及对导出后模型重新完成的独立验证。服务不会为缺失的GPU、权重或模型结构编造默认实现；缺失时明确拒绝启动。GPU/TorchScript部署需在目标环境完成验证，本次CPU测试不证明CUDA兼容性或工业精度。

## 5. 已提供的验证与未覆盖事项

运行 `python3 scripts/test-acceleration-models.py` 检查体积正交、温度参考、POD留出重建、分组泄漏拒绝、质量准入、DeepONet训练/留出预测、适用域和权重篡改。运行 `node scripts/test-acceleration-models.ts` 检查真实子进程、注册/追加验证、取消不发布、SI场交换、活的HTTP协议服务及模型身份绑定。

合成数据用于验证代码和数值链，不能证明真实冷板预测精度、跨拓扑泛化或加速收益。训练资料必须来自实际合格3D CHT案例；最终加速比还要包含采样、训练、推理、映射/修正及OpenFOAM剩余迭代。模型预测不会绕过当前物理校验。
