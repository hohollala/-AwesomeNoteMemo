function mountWorkspacePorts(card, id, title, controls) {
  let portGesture = null;
  for (const span of card.querySelectorAll('[data-port]')) {
    const port = document.createElement('button');
    port.type = 'button';
    port.className = span.className;
    port.dataset.port = span.dataset.port;
    port.title = span.title;
    port.setAttribute('aria-label', title + ' ' + span.title + ' 포트');
    span.replaceWith(port);
    if (port.dataset.port === 'input') {
      port.addEventListener('click', () => controls.connect(id));
      continue;
    }
    port.setAttribute('aria-pressed', 'false');
    let dragged = false;
    port.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      dragged = false;
      controls.gesture?.(true);
      portGesture = { x: event.clientX, y: event.clientY };
      port.setPointerCapture(event.pointerId);
    });
    port.addEventListener('pointermove', (event) => {
      if (!portGesture) return;
      if (!dragged && Math.hypot(event.clientX - portGesture.x, event.clientY - portGesture.y) >= 4) {
        dragged = true;
        controls.start(id, port);
      }
    });
    port.addEventListener('pointerup', (event) => {
      if (!portGesture) return;
      portGesture = null;
      controls.gesture?.(false);
      if (!dragged) return;
      const element = document.elementFromPoint(event.clientX, event.clientY);
      const target = element?.closest('[data-port="input"]');
      if (target && controls.root.contains(target)) controls.connect(target.closest('[data-node-id]').dataset.nodeId);
      else {
        controls.cancel();
        if (event.ctrlKey) controls.drop?.(id, event, element);
      }
    });
    port.addEventListener('lostpointercapture', () => {
      if (!portGesture) return;
      portGesture = null;
      controls.gesture?.(false);
      if (dragged) controls.cancel();
    });
    port.addEventListener('click', (event) => {
      if (event.detail && dragged) return;
      if (controls.active() === id) controls.cancel();
      else controls.start(id, port);
    });
  }
}
