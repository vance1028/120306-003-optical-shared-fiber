// 物理拓扑：把现场接线员的 wires 来件重建为各纤芯上的物理段历史。
// 约定：合成时间区间均为半开区间 [start, end)，区间终点不计。
// 逻辑通道编号不在本层出现——仪表面板上的通道是否真的送到台位，
// 只能由「哪根 strand、哪个端口、哪次实际跳纤」决定。

export function segmentKey(wire) {
  return `${wire.strand}/${wire.from}-${wire.to}`;
}

// 输入 wires（按到达顺序即可），输出按 strand 分组、时间有序的物理段序列。
export function buildTopology(wires) {
  const strands = new Map();
  for (const wire of wires) {
    if (!strands.has(wire.strand)) strands.set(wire.strand, []);
    strands.get(wire.strand).push(wire);
  }
  const topology = { strands: new Map() };
  for (const [strand, list] of strands) {
    const ordered = [...list].sort((a, b) => a.at - b.at);
    const segments = [];
    for (let i = 0; i < ordered.length; i += 1) {
      const wire = ordered[i];
      segments.push({
        key: segmentKey(wire),
        strand: wire.strand,
        from: wire.from,
        to: wire.to,
        wireId: wire.id,
        start: wire.at,
        end: i + 1 < ordered.length ? ordered[i + 1].at : Infinity,
      });
    }
    topology.strands.set(strand, segments);
  }
  return topology;
}

// 某根纤芯在时刻 at 生效的物理段；没有任何跳纤时为 null。
export function segmentAt(topology, strand, at) {
  const segments = topology.strands.get(strand);
  if (!segments) return null;
  return segments.find(segment => at >= segment.start && at < segment.end) ?? null;
}

// 某根纤芯上覆盖区间 [from, to) 的全部物理段（含部分相交），按时间有序。
export function segmentsWithin(topology, strand, from, to) {
  const segments = topology.strands.get(strand);
  if (!segments) return [];
  return segments.filter(segment => segment.start < to && segment.end > from);
}
