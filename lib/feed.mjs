// 仓库本地设备协议客户端。
// GET  /feed?stream=&offset=&limit= -> { stream, records, next, end }
// POST /inbox { id, payload }        -> { id, kind: 'receipt' }（仅证明报文进入设备端）
//
// 重复读取同一偏移得到相同来件；偏移不代表业务时刻或设备序号，因此本客户端
// 以记录自身的 id 去重，同步进度只用于分页，不用于业务判断。

export class FeedClient {
  constructor(origin, name) {
    this.origin = origin;
    this.name = name;
  }

  async getFeed(stream, offset, limit = 100) {
    const response = await fetch(
      `${this.origin}/feed?stream=${encodeURIComponent(stream)}&offset=${offset}&limit=${limit}`,
      { headers: { connection: 'close' }, signal: AbortSignal.timeout(3000) },
    );
    if (!response.ok) throw new Error(`${this.name} 读取 ${stream} 失败：HTTP ${response.status}`);
    return response.json();
  }

  // 拉取一个流的全部记录；seen 为已知记录 id 集合，返回新出现的记录。
  async drain(stream, seen) {
    const fresh = [];
    let offset = 0;
    for (;;) {
      const page = await this.getFeed(stream, offset);
      for (const record of page.records) {
        if (record && typeof record.id === 'string' && !seen.has(record.id)) {
          seen.add(record.id);
          fresh.push({ device: this.name, stream, record });
        }
      }
      if (page.end) break;
      offset = page.next;
    }
    return fresh;
  }

  async postInbox(id, payload) {
    const response = await fetch(`${this.origin}/inbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ id, payload }),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`${this.name} 收件失败：HTTP ${response.status}`);
    return response.json();
  }
}
