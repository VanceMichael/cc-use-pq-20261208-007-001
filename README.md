# 海冰交接台

海上观测站、测绘班和调度岗通过小型归档交接同一区段的资料。台账按区段和周期保存已接受的冰量网格、航迹和通告。项目的示例资料均为合成输入，不能用于实际通航决定。

## 本地运行

使用 Node.js 22。项目锁定 TypeScript 及 Node 类型声明。环境准备完毕后运行：

    npm test
    npm run build
    npm run acceptance
    npm start

服务默认监听本地 4175 端口，PORT 和 ICE_DESK_DIRECTORY 分别指定端口和台账目录。请为每个运行实例指定独立台账目录。命令行工具使用同一种台账格式，通过 node dist/src/cli.js --help 查看本地命令。

HTTP 的 POST /archive 接收 application/octet-stream 类型的二进制归档，POST /inspect 查看解码结果而不写台账。GET /receipts 可按区段、指纹和处理状态过滤，GET /districts/{district}/brief 查看简报，GET /districts/{district}/archive?issuer=station 下载所选来源的数据。GET /health 返回服务状态。归档接收回复 committed、duplicate、blocked 或 invalid；blocked 的完整回执可以回查。

跨班断传的归档走分段交接：POST /handovers/segments 接收 ICSG 分段信封，GET /handovers 列出交接（可按 state=waiting|completed|conflict、district、cycle 过滤），GET /handovers/{id} 回查单个交接的已收段、缺失序号、冲突原因与入账回执，DELETE /handovers/{id} 撤销污染或作废的交接。分段接收回复 200，响应体顶层 state 为 waiting、completed 或 conflict；内容身份冲突返回 409 并携带 conflict 视图，信封损坏返回 422，超过预算返回 413，台账锁占用返回 409。命令行可用 segment-split 切分归档、handover-receive 投递分段、handover-show 与 handover-list 回查。

## 归档与记录

归档使用大端字节序。ICED 标记后依次是版本、来源、周期分钟、长度前缀的区段编号和记录数。每条记录依次保存类型、压缩标记、编号、存储长度、展开长度及存储字节校验和，之后是记录体。记录体以修订号开头。网格使用游程表示冰量，航迹引用网格并保存位置和相对分钟，通告引用两者并附级别、截止分钟和原因。

归档大小不超过 4 MiB。记录和整个归档的展开体积也有独立限制。能确认记录边界时，台账保留错误位置和原因并接收合格记录；无法确认结构完整性的归档只保留回执。收件先核对同来源和引用，再写入周期。查询及导出读取已提交的台账，已办归档按传输字节核对重投。

站点提供网格，测绘班可提供网格或航迹，调度岗提供通告。相同编号应核对修订和来源，冲突内容会出现在回执上。航迹只引用同一周期的网格，通告的航迹和网格需要一致。低置信度、路径超界和已到期的记录不会成为当前通告的依据。

## 分段补传交接

一份归档可以切成多个 ICSG 分段信封跨班投递。交接编号（1 到 64 位字母、数字、`.`、`_`、`-`）是分段归集的唯一分区键；每个信封同时携带完整归档的 SHA-256、总长度、分段总数和本段偏移，使同一编号下的所有段绑定到同一份归档内容。信封为大端字节序：`ICSG` 标记、版本 1、保留字节 0、长度前缀的交接编号、u32 段序号、u32 段总数、u32 段偏移、u32 完整归档长度、u32 本段长度、u32 本段 CRC32、32 字节完整归档指纹，最后是段体。

交接状态只有三种，查询与投递回复均可区分：

- `waiting`（等待补传）：身份已建立但仍有缺失序号；已收段按序号和内容指纹去重，回执晚到导致的末段重投返回 `ack.state=duplicate`，不重复占用缓冲。
- `completed`（已完成）：全部序号齐套、字节范围连续覆盖、重组指纹与绑定一致后，按原归档字节调用同一套入账流程；同一交接只入账一次，重复投递整组段也不会产生第二条回执。入账结果记录在 `booking.outcome`（committed、blocked、duplicate 或 invalid），完整回执仍可经 `/receipts` 按归档指纹回查。
- `conflict`（段内容冲突）：同一编号收到指纹/长度/段布局不一致的段（`identity-mismatch`，即误接到同区段另一份归档）、同序号不同内容（`index-content-mismatch`）、字节范围重叠（`segment-range-overlap`）、齐套后布局不连续（`layout-mismatch`）或重组指纹不符（`archive-digest-mismatch`）。冲突段不落盘、不拼合、不入账；冲突状态保持到 `DELETE /handovers/{id}` 撤销后，才允许同一编号用正确段重新补传。

预算与隔离：单个未完成交接的完整归档长度不超过 4 MiB（`LIMITS.archiveBytes`），累计已收段字节同样受限；超出在解码或提交时拒绝。两份内容不同的交接即使属于同一区段同一周期，也使用各自的编号、状态文件和段目录，段不会跨编号归集，入账回执只挂在各自重组出的归档上。等待补传期间不向周期台账写入任何半成品，`/districts/{district}/brief` 等原周期查询照常读取已提交台账。

持久化：分段状态写入 `<ICE_DESK_DIRECTORY>/handovers/<交接编号的 SHA-256>.json`，段体写入同名目录下的 `<序号>.part`，均为临时文件加原子改名；每个交接另有 `<hash>.lock` 串行化同编号提交。服务重启后 `HandoverStore` 自动扫描并辨认已收段：未齐套的交接继续等待，已齐套但尚未入账的交接会在恢复时补齐并走幂等入账。HTTP 服务与命令行共用 `src/handover/store.ts` 这一种台账格式。

库接口：`splitArchive(id, bytes, chunkSize?)` 生成分段、`encodeSegment`/`decodeSegment` 处理信封、`new HandoverStore(directory, book?)` 提供 `submit`、`get`、`list`、`abort` 与启动恢复；未传入 `book` 时默认用同目录的 `Journal` 执行 `receive`。测试见 `tests/handover.test.ts` 与 `tests/handover.http.test.ts`，`npm run acceptance` 包含乱序补传、末段重投、重启续认和误接冲突的完整演示。
