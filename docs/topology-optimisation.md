# CNC cold-plate topology research

The Python modules under `src/engine/topology/py` solve a reduced, depth-averaged flow and heat-transfer problem. The study script reads a prismatic cover-plate STEP, evaluates the original pin layout, generates candidate layouts and ranks their reconstructed polygons under the supplied manufacturing and performance limits. Each candidate has a geometry ID. The script exports the selected candidate into the study output directory and compares its STEP cross-sections with the scored polygons.

## 在 ThermalSim 会话里生成候选 STEP

在当前任务的输入栏发送「列出可做 CNC 流道拓扑优化的针肋冷板」。Pi 会列出本项目已保存的盖板冷板 Case、各自的工况或不可用原因，以及适用于任意项目的内置 35 针肋算例。选中项目 Case 时，可用流量、入口温度、热源和材料取自该 Case。若有同名 Case，请按工况选择。

第一次试用可以直接发送「用内置 35 针肋冷板做 CNC 拓扑优化。刀径 2 mm，最小肋厚 1 mm，压降上限 12 Pa，请给我确认」。这块板的示例工况是 60 W、0.3 L/min 水、入口 25 °C。Pi 会询问缺少的参数；压降上限指进出口的绝对压差限值，单位为 Pa。

在确认卡核对源板、热流工况、刀径、最小肋厚、压降和二维计算配置。点击「确认并开始 CNC 冷板候选研究」后在本机后台运行。要修改可选 **Ask for changes** 并填写新值，随后会有新的确认卡。

完成后，同一会话会显示原板和候选的二维估算值、候选 STEP 路径及验证状态。发送「打开刚生成的候选 STEP」即可看模型，或发送「查看本任务 CNC 研究进度」。关闭后重开原任务也可以查询。每次研究的文件保存在当前项目的 `.thermal/topology-studies/<研究编号>/` 中。没有候选满足限制时会返回原因；要改变限制，可以在原会话发起下一次计算。

刀径与最小肋厚约束作用在重建后的平面轮廓；压降按同一二维模型筛选。采用候选做工程决策前，仍需检查保护区、正式三维网格和对应工况的热流结果。

## 比较多个流道设计

在原会话指定希望导出的数量，例如「刀径 2 mm，最小肋厚 1 mm，压降上限 300 Pa，最多生成 3 个候选」。支持 1 至 5 个，实际数量取决于通过制造检查和二维压降筛选的不同流道。确认后可以查询进度，停止的研究可在原输入和检查点均匹配时恢复。每个导出的 STEP 都有独立的几何标识和回读记录。

对已保存的盖板冷板 Case，可在原会话要求「用与源板相同的工况，三维验证选中的候选」。核对原板、候选、热负荷和验收条件，确认后运行。二维研究的预计温度和压降可用于初筛。三维判断使用严格网格、收敛、守恒和压降记录；改善结论还需要有依据的比较不确定度。内置教学示例可直接生成 STEP，独立三维比较需要绑定包含完整工况的项目 Case。

三维确认卡同时列出两块板共用的流体焓方程求解设置。原板和候选使用各自的 STEP 重新划网。结果中可查看每块板的最高温、进出口压降、守恒误差以及候选判定。

## Running the checks

The numerical checks use Python 3.12 with NumPy and SciPy. To install the pinned numerical runtime on demand in the configured ThermalSim home, run from the source directory

```sh
.thermal-home/runtime/python/bin/python3 -I -B scripts/setup/numeric-runtime.py .thermal-home
THERMAL_HOME="$(cd .thermal-home && pwd -P)" npm run test:topology
```

An existing numerical installation can be supplied through `THERMAL_NUMERIC_PYTHON_DIR` and a compatible `THERMAL_PYTHON`. The STEP integration check also needs `THERMAL_OCP_PYTHON_DIR` and `GMSH_PYTHON_DIR`. The test command reports skipped stages when optional dependencies are absent.

`npm run test:topology-pi` checks Case selection, the confirmation boundary, cancellation and persisted receipts. With the local numerical and CAD runtimes installed, `npm run test:topology-pi-native` exercises the registered Pi tools against a saved Case. To verify the saved 0.1 L/min, 61-pin fixture as well, pass its containing project directory, for example `npm run test:topology-pi-native -- .thermal-home/projects/test-coldplate`. The test copies the source Case inputs into a fresh project under `.scratch`.

## Working with a candidate

`scripts/test-topology-step.py` contains a runnable example with a domain job, CNC settings, heat and flow inputs, and a pressure-drop limit. With the numeric and CAD environments configured, the standalone entry takes a domain job JSON file, a settings JSON file and a fresh output directory.

```sh
"$THERMAL_PYTHON" -I -B scripts/topology_loop.py domain-job.json settings.json study-output
```

The resulting `loop-report.json` records reduced-model estimates and STEP readback. When a compatible calibration is supplied, the study records it and applies the same corrections to baseline scoring, final selection and readback. The independent 3D validation measures protected solids and mapped heat patches, checks every mesh region and compares the original and candidate under the saved duty point. See the [validation contract](../src/engine/topology/README-validation.md) for the supported geometries, reference data and acceptance criteria.

Section numbers in imported module comments refer to the upstream v3 design notes shipped with the patch.
