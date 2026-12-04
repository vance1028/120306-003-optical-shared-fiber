// 本地联调全流程演示：合成设备、无真实激光控制。
// 运行：node tools/demo.mjs
//
// 流程对应现场纪律：
//  1. 同步三种设备来件，查询初始实用光路（旧仪表亮灯但不能确证）
//  2. 租户提交试验；管理员下跳纤/激励指令（inbox 只给收讫，feed 才是实证）
//  3. 确认采样、封存证据；尝试把旧仪表波形挂到错误物理路径（被拒）
//  4. 乙的连续窗口不足 -> 只允许一次重测并交代已发区间
//  5. 甲的独立支路继续；备纤芯接续前要求反向测通
//  6. 迟到回环追查已签收观测：不改写原交付，按窗口内实际作用裁决
//  7. 查询实用光路、可办下场试验、证据覆盖与备纤申请

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHubServer } from './hub.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const data = name => join(root, 'data', name);

function heading(title) {
  console.log(`\n=== ${title} ===`);
}
async function getJson(origin, path) {
  const response = await fetch(origin + path);
  return response.json();
}
async function postJson(origin, path, body) {
  const response = await fetch(origin + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.json();
}
const command = (id, device, kind, payload, at) => ({ id, device, at, payload: { kind, ...payload } });

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'optical-demo-'));
  const ledgerFile = join(dir, 'ledger.json');
  const server = await createHubServer(
    { field: data('field.json'), old: data('meter-old.json'), newer: data('meter-new.json') },
    ledgerFile,
  );
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  try {
    heading('1. 同步现场接线员、旧仪表、新仪表来件');
    console.log(JSON.stringify(await postJson(origin, '/sync', {})));

    heading('2. 时刻 5：旧仪表有收光功率，但无激励、无双向见证 -> 不是实用光路');
    console.log(JSON.stringify((await getJson(origin, '/paths?at=5')).paths, null, 1));

    heading('3. 时刻 20：G 完成 exp-E 双向测通 -> 成为实用光路；G2 尚无跳纤');
    console.log(JSON.stringify((await getJson(origin, '/paths?at=20')).paths, null, 1));

    heading('4. 租户提交试验（甲 E 在改接后的 B 段独立发；乙 G 需 7 段连续窗口；甲 K 在备纤 G2 依赖已签收的 s1）');
    const submissions = [
      command('cmd-E', 'field', 'submit', {
        experimentId: 'E', tenant: 'jia', strand: 'G', tone: 'exp-E',
        length: 6, from: 42, stableThrough: 78,
      }, 41),
      command('cmd-G', 'field', 'submit', {
        experimentId: 'G', tenant: 'yi', strand: 'G', tone: 'exp-G',
        continuous: 7, length: 6, from: 36, stableThrough: 60,
      }, 34),
      command('cmd-K', 'field', 'submit', {
        experimentId: 'K', tenant: 'jia', strand: 'G2', tone: 'exp-K',
        needs: ['s1'], length: 20, from: 42, stableThrough: 90,
      }, 38),
    ];
    for (const item of submissions) console.log(JSON.stringify(await postJson(origin, '/command', item)));

    heading('5. 管理员下跳纤与激励指令：inbox 仅返收讫，业务待 feed 实证');
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-patch-g2', 'field', 'patch-order', { strand: 'G2', from: 'p2', to: 'A' }, 39))));
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-excite-k', 'newer', 'excite', { port: 'p2', tone: 'exp-K' }, 41))));

    heading('6. 确认采样：甲封存 E 的证据包（B 段窗口 [42,48)，全程同物理路径且双向确证）');
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-seal-E', 'newer', 'sample', {
        bundleId: 'b-E', tenant: 'jia', strand: 'G', window: [42, 48], tone: 'exp-E',
      }, 49))));

    heading('7. 越界采样被拒：窗口 [28,32) 跨越 w2 实际改接（G/p1-A -> G/p1-B）');
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-seal-bad', 'newer', 'sample', {
        bundleId: 'b-bad', tenant: 'jia', strand: 'G', window: [28, 32], tone: 'exp-E',
      }, 33))));

    heading('8. 旧仪表波形认领：窗口外的 om2 被拒；om4 与证据包同端口、同物理路径、同窗口，仅作功率附注');
    console.log('8a. 窗口外来件不能附注:');
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-attach-bad', 'old', 'attach-old', {
        bundleId: 'b-E', reading: { id: 'om2', boot: 'a', port: 'p1', power: 9, at: 35 },
      }, 50))));
    console.log('8b. 同物理路径、同窗口的旧读数仅作功率附注（不参与确证）:');
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-attach-ok', 'old', 'attach-old', {
        bundleId: 'b-E', reading: { id: 'om4', boot: 'a', port: 'p1', power: 9, at: 45 },
      }, 51))));

    heading('9. 乙的连续窗口不足（实得 6 < 最少 7）：安排一次重测并交代已发区间 [36,42)');
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-retest-g', 'field', 'retest', {
        experimentId: 'G', coveredWindow: [36, 42],
      }, 43))));
    heading('9b. 第二次重测被拒');
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-retest-g-2', 'field', 'retest', {
        experimentId: 'G', coveredWindow: [36, 42],
      }, 44))));

    heading('10. 时刻 60：G2 只有正向见证 -> 接续请求被拒（缺反向测通）');
    console.log(JSON.stringify((await getJson(origin, '/paths?at=60')).paths.filter(p => p.strand === 'G2'), null, 1));
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-cont-early', 'field', 'continue', {
        experimentId: 'K', backupStrand: 'G2',
      }, 60))));

    heading('11. 时刻 79：G2 完成双向测通 -> 接续可承诺');
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-cont-ok', 'field', 'continue', {
        experimentId: 'K', backupStrand: 'G2',
      }, 79))));

    heading('12. 迟到回环追查已签收观测 s1：同窗口同路径，但窗口内实际作用成立 -> 维持原签收');
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-dispute-1', 'field', 'dispute', {
        receiptId: 's1', loopback: { id: 'late-1', strand: 'G', loop: 'back', at: 15 },
      }, 85))));
    heading('12b. 无关来件（改接后的回环）不能否定原交付');
    console.log(JSON.stringify(await postJson(origin, '/command',
      command('cmd-dispute-2', 'field', 'dispute', {
        receiptId: 's1', loopback: { id: 'late-2', strand: 'G', loop: 'out', at: 35 },
      }, 86))));

    heading('13. 查询：每条实用光路（时刻 85）');
    console.log(JSON.stringify((await getJson(origin, '/paths?at=85')).paths, null, 1));
    heading('14. 查询：可办的下场试验与阻塞原因（时刻 85）');
    console.log(JSON.stringify((await getJson(origin, '/experiments?at=85')).experiments, null, 1));
    heading('15. 查询：证据覆盖、受保护区间、争议裁决');
    console.log(JSON.stringify(await getJson(origin, '/coverage'), null, 1));
    heading('16. 查询：备纤申请与签收对应');
    console.log(JSON.stringify(await getJson(origin, '/bookings'), null, 1));
    heading('17. 追加式台账（原交付 s1 仍在，争议与否定只追加不改写）');
    const ledger = await getJson(origin, '/ledger');
    console.log(JSON.stringify(ledger.entries.map(({ seq, type }) => ({ seq, type })), null, 1));
  } finally {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
