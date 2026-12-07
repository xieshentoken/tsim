<!-- tutorial: reference -->
# Colab meshing and solving

先在 **Choose project or conversation** 打开算例所属的项目和会话，再看 **Simulation Setup** 中的网格状态。已有结果可直接从 **Project & results → Results** 重开。需要计算时，按当前状态选择入口。

| 当前状态 | 从哪里开始 |
| --- | --- |
| 本机已有正式验收的网格 | 按第 2 节把已验网格上传到 Colab 求解。可用 CLI 或手动传包。 |
| 尚未划网，面板提供云端盒体网格方案 | 按第 3 节在云端划网，通过检查后再提交求解。 |
| 只有经过严格检查的审查网格，准备做独立验证 | 按第 4 节导出验证笔记本，分段计算并取回检查点。 |

## 1. 核对工况、资源和回传位置

- **模型与工况。** 在 **Current analysis model** 核对模型修订，在 **Review settings** 核对单位、固体和流体域、材料、热源总功率及施加位置。按实际工况核对接触、进出口或外部热边界。同一模型可以在不同会话中使用不同工况。
- **计算类型。** 这里的正式云端求解支持 OpenCFD OpenFOAM v2512 稳态热算例。瞬态和热–结构耦合使用对应的专用流程。
- **计算资源。** 使用 CLI 时，打开 **Cloud computation (Colab CLI)**。首次使用先安装并登录面板指定的 Colab CLI，点 **Choose Colab CLI** 选择可执行文件。连接已有 CPU 运行时，或点 **Create Colab runtime** 创建。按网格估算、可用内存、磁盘和时限选择配置。若面板提示缺少求解器，点 **Install OpenFOAM v2512**，等待就绪。
- **本地目录。** 在 **Cloud solve (manual transfer) → Cloud return storage** 查看目的地。默认保存到当前项目的 `cases`。点 **Choose folder…** 可指定其他目录，**Use project default** 可恢复默认。为完整场、下载缓存和本地核验预留空间。

## 2. 已有验收网格，上传求解

**从 ThermalSim 提交。** 在 **Cloud computation (Colab CLI)** 填写 **CPU cores**、**Required RAM (GiB)** 和 **Time limit (minutes)**。点 **Prepare cloud solve**，核对运行时、网格、资源和预计传输量。确认后点 **Approve and submit cloud solve**。远端完成后按第 5 节取回完整结果。

**手动使用 Colab 笔记本。** 在 **Cloud solve (manual transfer)** 点 **Export cloud solve package** 和 **Save Colab notebook**。压缩整个导出目录，在 Colab 上传保存的笔记本，按顺序运行环境准备、上传与输入校验单元，再运行求解单元。完成后下载返回包，在本机解压。回到原会话点 **Import cloud solve results**，选择解压后的 `return/` 目录或其中的结果清单。

## 3. 先在云端划网，再求解

云端划网入口目前适用于能生成轴对齐盒体网格的稳态 STEP 算例，边界需能按平面或外表面定义。在 **Simulation Setup** 确认模型、域和工况，估算网格后，到 **Cloud computation (Colab CLI)** 查看是否提供 **Cloud mesh resolution**。复杂曲面、内流道或特殊端口若没有可用的盒体方案，可先在本机生成并验收适用网格，再按第 2 节上传。

1. 在 **Cloud mesh resolution** 选择可用分辨率，核对预估单元数和内存。在 **Cloud mesh destination** 选择网格保留位置。
2. **准备直接在云端求解**时选 **Keep mesh on runtime for in-place solving**。点 **Prepare cloud mesh** 核对划网方案，再点 **Approve and submit cloud mesh**。完成后检查原任务的网格验收回执。若面板提示取回，点 **Retrieve cloud mesh acceptance**。核对实际单元数、检查状态和运行时。
3. 保留该运行时，在同一任务点 **Prepare in-place cloud solve**，核对回执后点 **Approve and submit in-place cloud solve**。划网和求解各有一次独立的提交。
4. **需要在本机保留网格**时，在第 1 步改选 **Download mesh for local acceptance**，同样准备并提交划网。完成后点 **Download and check cloud mesh**。本机复验通过，再按第 2 节提交云端求解。

## 4. 用审查网格做独立验证

在 **Mesh · Cartesian review grid** 核对当前候选。如果只有候选文件夹，点 **Check candidate mesh…** 选择其 `case` 目录。核对父目录、模型修订和网格身份，运行 **Run strict checks**。各域通过后点 **Use checked mesh as current review grid**。若已有匹配的 **Selected review grid · current**，可直接导出。

在 **Review-grid thermal validation** 点 **Export Colab validation ZIP and notebook**。保留同一导出目录内配套的笔记本和 `thermal-review-grid.zip`。在 Colab 上传笔记本及 ZIP，依次运行安装、输入核验、编译和检查点工具，再运行 **Run a segment and download its checkpoint**。每段结束保存返回的检查点 ZIP。需要续算时，用原输入和最近完整的检查点恢复。

原项目会识别系统下载目录、导出目录或指定回传目录里的匹配检查点。已有归档可用 **Import existing checkpoint…** 选择检查点 ZIP。若配套输入 ZIP 在另一目录，按提示另行选择。审查网格的严格检查覆盖网格拓扑和几何质量。将温度用于工程判断前，还需核对材料与接触归属、热平衡和收敛情况。

## 5. 查看结果并结束云端作业

- **CLI 正式求解。** 面板出现温度预览后，保持运行时在线，点 **Download and verify full results**。本机核验完成后，右侧自动显示温度场，可从 **Project & results → Results → Runs** 重开。手动传包导入成功后也从这里查看。
- **验证检查点。** 打开 **Project & results → Results → Review-grid checkpoints → Open checkpoint**，核对迭代数和收敛标记。**Mesh temperatures** 展示抽样边界面的原始温度。需要查看连贯表面时选 **Continuous contours**，由本机 ParaView 读取配套数据并插值。
- **结束运行时。** 确认所需网格、完整结果或续算检查点已保存并能在本机重开，再释放不用的 Colab 运行时。若连接中断，回到原任务，点 **Refresh cloud job status** 核对作业号。上传中断时可按提示点 **Resume approved transfer**。下载完整结果时中断，可再次点 **Download and verify full results**，复用已校验的数据块。
