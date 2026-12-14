# 协议对照测试向量 · Protocol Test Fixtures

[← 返回网页配置器说明](../../README.md) · [固件二进制通信协议](../../../firmware/docs/protocol.md)

---

网页配置器使用 TypeScript 编解码 FLOW AIO45 二进制协议帧；本目录下的 JSON 对照向量由同仓 `firmware/` 的 Python 工具从 C 头文件与主机测试程序中直接导出，确保前端、Python 工具与板载 C 固件对每一条命令和字节偏移的定义逐位一致。

修改固件协议字段、命令版本、状态码或标定结构后，请在**仓库根目录**运行以下命令刷新向量并检查 `git diff`：

```sh
python3 -I firmware/tools/gen_web_vectors.py > dashboard/test/fixtures/duck-onboard-vectors.json
python3 -I dashboard/scripts/gen_calibrate_vectors.py firmware dashboard/test/fixtures/calibrate-vectors.json
```

| 向量文件 | 覆盖内容 |
| --- | --- |
| `duck-onboard-vectors.json` | 21 条命令编号与版本、错误类别/原因表、走路状态与停止原因，以及 `INFO` / `STATUS` / `DEBUG` / `RC` / `SWITCHES` / `AUX_PORT` / `MODELS` / `DRIVE` / `SOUND` 等模拟帧与解码期望值 |
| `calibrate-vectors.json` | `CALIBRATE` 各子命令进度头、标定块与两步采样报告对照样本 |
| `real-board-vectors.json` | 真实 AIO45 主控板采集的 `SERVO_INFO` 等原始十六进制回复样本（芯片唯一编号已脱敏为演示值） |

如需从新的实板抓包记录（每项含 `hex` 字段）重新生成 `real-board-vectors.json`：

```sh
python3 -I dashboard/scripts/gen_real_board_vectors.py firmware replies.json dashboard/test/fixtures/real-board-vectors.json
```
