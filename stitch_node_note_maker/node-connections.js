const canvas = document.querySelector('[data-node-canvas]');
const layer = canvas.querySelector('svg');
const style = document.getElementById(canvas.dataset.styleControl || 'connection-style');
const portLead = 20;

function portCenter(node, type, bounds, scale) {
  const port = node.querySelector('[data-port="' + type + '"]').getBoundingClientRect();
  return { x: (port.left + port.width / 2 - bounds.left) / scale, y: (port.top + port.height / 2 - bounds.top) / scale };
}

function roundedElbow(points) {
  const route = points.filter((point, index) => index === 0 ||
    point.x !== points[index - 1].x || point.y !== points[index - 1].y);
  const start = route[0];
  let path = `M ${start.x} ${start.y}`;
  for (let index = 1; index < route.length - 1; index++) {
    const previous = route[index - 1];
    const corner = route[index];
    const next = route[index + 1];
    const incoming = Math.hypot(previous.x - corner.x, previous.y - corner.y);
    const outgoing = Math.hypot(next.x - corner.x, next.y - corner.y);
    if (previous.x === next.x || previous.y === next.y) {
      path += ` L ${corner.x} ${corner.y}`;
      continue;
    }
    const radius = Math.min(portLead / 2, incoming / 2, outgoing / 2);
    const before = { x: corner.x + (previous.x - corner.x) * radius / incoming,
      y: corner.y + (previous.y - corner.y) * radius / incoming };
    const after = { x: corner.x + (next.x - corner.x) * radius / outgoing,
      y: corner.y + (next.y - corner.y) * radius / outgoing };
    path += ` L ${before.x} ${before.y} Q ${corner.x} ${corner.y} ${after.x} ${after.y}`;
  }
  const end = route.at(-1);
  return `${path} L ${end.x} ${end.y}`;
}

function connectionPath(start, end, source, target, bounds, scale) {
  const begin = `M ${start.x} ${start.y}`;
  const finish = `L ${end.x} ${end.y}`;

  if (style.value === 'straight') {
    return `${begin} ${finish}`;
  }
  if (start.y <= end.y) {
    const middleY = (start.y + end.y) / 2;
    if (style.value === 'rounded-elbow') {
      return roundedElbow([start, { x: start.x, y: middleY }, { x: end.x, y: middleY }, end]);
    }
    if (style.value === 'elbow') {
      return `${begin} V ${middleY} H ${end.x} ${finish}`;
    }
    return `${begin} C ${start.x} ${middleY}, ${end.x} ${middleY}, ${end.x} ${end.y}`;
  }

  const first = { x: start.x, y: start.y + portLead };
  const last = { x: end.x, y: end.y - portLead };
  const left = (Math.min(source.left, target.left) - bounds.left) / scale;
  const right = (Math.max(source.right, target.right) - bounds.left) / scale;
  const gap = source.right < target.left ? (source.right + target.left) / 2
    : target.right < source.left ? (target.right + source.left) / 2 : null;
  const lane = gap === null
    ? (left > bounds.width / scale - right ? left - portLead / 2 : right + portLead / 2)
    : (gap - bounds.left) / scale;
  if (style.value === 'elbow') {
    return `${begin} V ${first.y} H ${lane} V ${last.y} H ${end.x} ${finish}`;
  }
  if (style.value === 'rounded-elbow') {
    return roundedElbow([start, first, { x: lane, y: first.y }, { x: lane, y: last.y }, last, end]);
  }
  const direction = Math.sign(lane - start.x);
  const arrival = Math.sign(end.x - lane);
  const radius = Math.min(portLead / 2, Math.abs(lane - start.x) / 2, Math.abs(end.x - lane) / 2);
  return `${begin} V ${first.y - radius}
    Q ${start.x} ${first.y} ${start.x + direction * radius} ${first.y}
    H ${lane - direction * radius} Q ${lane} ${first.y} ${lane} ${first.y - radius}
    V ${last.y + radius} Q ${lane} ${last.y} ${lane + arrival * radius} ${last.y}
    H ${end.x - arrival * radius} Q ${end.x} ${last.y} ${end.x} ${last.y + radius} ${finish}`;
}

function drawConnections() {
  const bounds = layer.getBoundingClientRect();
  const scale = bounds.width / layer.clientWidth;
  if (!scale) return;
  const nodes = new Map(Array.from(canvas.querySelectorAll('[data-node-id]'), (node) => [node.dataset.nodeId, node]));
  for (const path of layer.querySelectorAll('[data-from]')) {
    const sibling = path.previousElementSibling;
    const hit = sibling?.classList.contains('workspace-edge-hit') ? sibling : null;
    const source = nodes.get(path.dataset.from);
    const target = nodes.get(path.dataset.to);
    if (!source || !target) {
      path.removeAttribute('d');
      hit?.removeAttribute('d');
      continue;
    }
    const geometry = connectionPath(
      portCenter(source, 'output', bounds, scale),
      portCenter(target, 'input', bounds, scale),
      source.getBoundingClientRect(),
      target.getBoundingClientRect(),
      bounds,
      scale,
    );
    path.setAttribute('d', geometry);
    hit?.setAttribute('d', geometry);
  }
}

function removeNode(button) {
  button.closest('[data-node-id]').remove();
  drawConnections();
}

const observer = new ResizeObserver(drawConnections);
observer.observe(canvas);
for (const node of canvas.querySelectorAll('[data-node-id]')) observer.observe(node);
canvas.addEventListener('graphlayout', drawConnections);
style.addEventListener('change', drawConnections);
window.addEventListener('resize', drawConnections);
drawConnections();
