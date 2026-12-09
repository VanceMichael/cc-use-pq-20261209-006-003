# 场边比赛技术台

技术台从本地二进制文件接收场边记录。它依照赛程、名单和事件顺序复核换人、进球与判罚。确认结束的比赛参加小组积分，未结束的比赛只显示技术记录。所有示例均为合成；本项目不连接真实赛场、报名系统或比分平台。

## 启动

使用 Node.js 22.15 或较新 22.x，安装锁定依赖后执行 `npm test`，或者执行 `npm run build && npm run acceptance`。验收会生成本地比赛文件，演示坏包隔离、比赛归档、成绩复查以及查询换人。程序是离线命令行工具。

## 日常工作

- `npm start -- pack MATCH-JSON BUNDLE` 将编辑记录转换为比赛包，`inspect BUNDLE` 显示解析后的事件。
- `npm start -- attest CORRESPONDENCE-JSON LINK` 把技术台确认的跨设备进球对应关系转换为带摘要的对应证据（PSCR）。
- `npm start -- archive SCHEDULE ARCHIVE [BUNDLE...]` 检查场地登记和全部来件后合并原始证据。完全相同的场边档案可重发，同一设备序号的不同内容或同一比赛的两份不同档案需人工处理。检查不通过时原输出不被替换。同一赛程登记了主、备两台设备时，可同时接收两台的比赛包；两份独立日志必须配合对应证据才能消重。
- `npm start -- inventory ARCHIVE` 复核已归档比赛、来源大小和重复次数。
- `npm start -- review ARCHIVE REPORT` 产生可复算的 JSON，`check ARCHIVE REPORT` 核对历史报表与源材料，发现不同返回退出码 2。
- `npm start -- group ARCHIVE GROUP` 查询小组积分、比赛状态和比分来源。已完赛按胜三分、平一分、负零分排列，依次比较积分、净胜球、进球。相同数值按球队编号稳定展示。`qualify ARCHIVE GROUP SLOTS` 只在排定比赛均结束时给出确定晋级人选，晋级边界同分时列出待决队。
- `npm start -- reconcile ARCHIVE MATCH` 查看一场比赛的双设备核对结论：每个进球保留的设备出处、已对应消重的序号对、仅一台设备记录的进球以及待核对原因。
- `npm start -- timeline ARCHIVE MATCH FIRST LAST` 按包含起止序号的范围回看，`score-at ARCHIVE MATCH SECOND` 查询某秒内行动结束后的比分。相同时钟秒按事件顺序记录。
- `npm start -- players ARCHIVE MATCH` 查看换人和红黄牌影响下的个人在场时间，`bench ARCHIVE TEAM` 查看换人出处，`discipline ARCHIVE [GROUP]` 汇总已完赛的处罚，`lead ARCHIVE MATCH` 查询领先时间，`team ARCHIVE TEAM` 查询积分证据和赛程。
- `npm start -- compare BEFORE-ARCHIVE AFTER-ARCHIVE` 比较同一参赛范围两次检查的名次、比分变化与原始来源。

## 双设备核对

一场比赛可在赛程中为主记录设备 `recorder` 另行登记一台不同的备用设备 `backup`。两台设备各自产生完整、独立校验的比赛包；技术台另外给出对应证据，逐条声明主队日志与备机日志中实为同一次动作的两个本地进球序号。消重规则如下：

- 只有被对应证据点名、且双方进球事实（主客、球衣、是否乌龙）一致、比赛时钟相差不超过 10 秒的两条进球才合并为一次动作；合并后的进球保留两台设备的出处。
- 未被任何对应关系点名的进球不做臆测合并：仅备机记录的进球视为备机合法补记主机漏记，仅主机记录的进球同样保留。最终比分反映这场真正的完赛结果，不会因两份档案并存而多算或少算一分。
- 缺少对应证据、对应序号缺失或不是进球、事实不一致、超出时间窗口，或合并后时间线无法通过比赛规则校验时，该场进入 `review` 待核对：技术记录仍可查看，但不更新确定积分、不进入小组排名与晋级结论，`coverage.review` 与 `reconcile` 的 `pending` 会列出原因。
- 对应证据与比赛包同样带版本、长度和内容摘要；损坏的对应证据直接报错且不替换既有归档，串到其他场次或设备不符的证据不予采纳。完全相同的档案与证据重发保持幂等。未登记备用设备的赛程继续按原单设备流程工作，旧数据无需改动。

## 资料契约

赛程 JSON 的 `teams` 每项有 `id`、`group`、`name`、`sheet`。名单项包含运动员编号 `id`、球衣号 `jersey`、名字 `name`、资格标识 `eligible`。一场比赛有 `id`、`home`、`away`、独立登记号 `recorder`、可选且必须与主机不同的备用设备 `backup`、半场时长 `half`、比赛时间上限 `maximum`、换人上限 `substitutions`、两队首发球衣号数组 `selections`。比赛组别取自球队。相同赛程中每两支队只安排一次交锋。

单场编辑记录声明 `match`、`recorder`、`serial` 及按写入顺序排列的 `actions`。每项有 `kind`、`second` 和可选的 `sequence`。阶段动作为 `start`、`half`、`resume`、`finish`。开场在零时刻，休息采用停止的比赛时钟，进球按当前有效球员确认，乌龙计入对方；换入者必须有资格且未曾上场。已被红牌或同场两黄罚下的球员不能参与后续动作。具体字段可参考 `examples/sample.ts`。

单场包与证据合档分别带有版本、小端长度、内部条目范围和内容摘要。非法字段、截断、额外尾部、声明冲突均有独立报错。摘要供离线发现不一致，在信任的本地环境使用。已知设备许可取自另行准备的赛程资料。
