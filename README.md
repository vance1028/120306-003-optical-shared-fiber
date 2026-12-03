# 光通信实验间的可撤光路与试验接续

## 现场资料

wires 给物理端口、每条纤芯和部署过程。meter 的 power 是接收观察，tone 为激励标记，boot 独立。verify 的 loop 指哪一个方向已有现场见证。slots 的 continuous 约束给连续采样最小时间段；receipt 是实际领取的资料版本。

routes 的 change 是实际改接，claim 中 stableThrough 仅是租户已经获得的接续时限。光功率仅可说明读数。本地合成时间区间的终点不计。

## 终端联调

使用 Node.js 24。现场资料为合成数据，多个本机设备进程可用不同的 JSON 来件运行。默认端口由系统分配，启动时输出 port，可在资料路径后另传端口。

    node tools/device.mjs inputs.json
    npm test

以 GET /feed 读取来件，stream 是文件的顶层数组名。offset 表示已读条数，limit 表示本页上限，本机返回 stream、records、next、end。重复读取同一偏移会得到相同来件，偏移不代表业务时刻或设备序号。

向 POST /inbox 发送包含 id、payload 的 JSON 对象，可看到程序原样记录所收到的来件，并返回 HTTP 202 和同一 id。收讫只证明报文进入设备端，业务动作与外部物证由对应的来件确认。
