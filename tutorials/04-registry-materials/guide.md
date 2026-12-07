<!-- tutorial: reference -->
# 连接 Registry 并按需导入材料

把 Registry 中的材料卡用到当前 STEP 组件。连接设置只需保存一次。ThermalSim 会把选定的参数和卡片来源保存在任务里，之后可离线使用。

## 1. 创建只读令牌

1. 启动本机 Registry，在浏览器地址栏输入 `http://127.0.0.1:8737`。
2. 用管理员账户登录，打开 **账户 → API 令牌**。
3. 填写用途，例如 `ThermalSim`。角色选 **只读（Viewer）**，点击 **创建令牌**。令牌只显示一次，请复制后直接粘贴到下一步的设置中。

## 2. 在 ThermalSim 保存连接

1. 打开 **Settings → Registry**。
2. 在 **Registry address** 保留默认地址 `http://127.0.0.1:8737`，或填写本机 Registry 实际使用的地址。
3. 将令牌粘贴到 **Registry Viewer token**，点击 **Save Registry settings**。
4. 点击 **Test Registry connection**。出现 **Registry connection verified.** 即可开始取材。

## 3. 给 STEP 组件补材

1. 在当前任务的 **Simulation Setup** 选择 STEP 并完成几何检查。
2. 在 **Components and materials** 勾选一个标为 **Material missing** 的组件。ThermalSim 能识别牌号且本机材料库没有匹配项时，会主动查找。也可以点击 **Find Registry material for …**，按材料名称、牌号或别名搜索。
3. 选择具体的卡片版本，核对导热率、密度、比热和来源，再点击 **Use this material in …**。组件的 **Material source** 会显示卡片版本和哈希。
4. 填完其他组件与热条件，点击 **Confirm materials and thermal conditions**，继续使用原有仿真流程。

可导入的卡片须已批准、未停用，并包含恒定的各向同性导热率、密度和比热。若连接测试失败，检查 Registry 是否运行、地址是否正确、令牌是否为只读角色；也可以使用本机材料库或手动录入。

卡片取回后，本次连接即结束。即使这时关闭 Registry，也可以把材料应用到组件，或者在重开任务后查看已保存的数值与来源。
