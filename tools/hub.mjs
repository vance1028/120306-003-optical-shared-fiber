// 枢纽 HTTP 入口与 CLI。
//
// 启动：
//   node tools/hub.mjs <field.json> <meter-old.json> <meter-new.json> <ledger.json> [port]
//
// 路由：
//   POST /sync             同步三个设备的资料流
//   GET  /paths?at=        查询每条实用光路（物理路径、激励、双向见证、是否确证）
//   GET  /experiments?at=  查询可办的下场试验及阻塞原因
//   GET  /coverage         查询证据覆盖、受保护区间与争议裁决
//   GET  /bookings         查询备纤芯申请与签收对应关系
//   POST /command          业务命令（先入设备 inbox 收讫，再做领域裁决）
//   GET  /ledger           查看追加式台账

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { Hub } from '../lib/hub.mjs';
import { Ledger } from '../lib/ledger.mjs';
import { FeedClient } from '../lib/feed.mjs';
import { startDevice } from '../lib/local-device.mjs';

function reply(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readJson(req) {
  const blocks = [];
  let bytes = 0;
  for await (const block of req) {
    bytes += block.length;
    if (bytes > 65536) throw new Error('报文过长');
    blocks.push(block);
  }
  return JSON.parse(Buffer.concat(blocks).toString('utf8'));
}

export async function createHubServer(sources, ledgerFile) {
  const [field, oldMeter, newMeter] = await Promise.all([
    startDevice(sources.field, 'field'),
    startDevice(sources.old, 'old'),
    startDevice(sources.newer, 'newer'),
  ]);
  const devices = {
    field: new FeedClient(field.origin, 'field'),
    old: new FeedClient(oldMeter.origin, 'old'),
    newer: new FeedClient(newMeter.origin, 'newer'),
  };
  const ledger = await Ledger.open(ledgerFile);
  const hub = new Hub(devices, ledger);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (req.method === 'GET' && url.pathname === '/paths') {
        const at = Number(url.searchParams.get('at') ?? '999');
        reply(res, 200, { at, paths: hub.queryPaths(at) });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/experiments') {
        const at = Number(url.searchParams.get('at') ?? '999');
        reply(res, 200, { at, experiments: hub.queryExperiments(at) });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/coverage') {
        reply(res, 200, hub.queryCoverage());
        return;
      }
      if (req.method === 'GET' && url.pathname === '/bookings') {
        reply(res, 200, { bookings: hub.queryBookings() });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/ledger') {
        reply(res, 200, { entries: hub.ledger.view() });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/sync') {
        const count = await hub.sync();
        reply(res, 200, { ingested: count, syncErrors: hub.syncErrors });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/command') {
        const command = await readJson(req);
        if (!command || typeof command.id !== 'string' || !command.payload?.kind) {
          reply(res, 400, { error: '命令须含 id 与 payload.kind' });
          return;
        }
        const outcome = await hub.handle(command);
        reply(res, 200, outcome);
        return;
      }
      reply(res, 404, { error: '枢纽端点不存在' });
    } catch (error) {
      reply(res, 400, { error: error.message });
    }
  });

  server.stop = async () => {
    await new Promise(resolve => server.close(resolve));
    await Promise.all([field.stop(), oldMeter.stop(), newMeter.stop()]);
  };
  return server;
}

async function main() {
  const [fieldFile, oldFile, newFile, ledgerFile, rawPort = '0'] = process.argv.slice(2);
  const port = Number(rawPort);
  if (!fieldFile || !oldFile || !newFile || !ledgerFile || !Number.isInteger(port) || port < 0) {
    throw new Error('用法：node tools/hub.mjs <field.json> <meter-old.json> <meter-new.json> <ledger.json> [port]');
  }
  // 提前校验资料可解析。
  await Promise.all([readFile(fieldFile, 'utf8'), readFile(oldFile, 'utf8'), readFile(newFile, 'utf8')]);
  const server = await createHubServer(
    { field: fieldFile, old: oldFile, newer: newFile },
    ledgerFile,
  );
  server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
