(async () => {
  const home = document.querySelector('#workspace-home');
  const editor = document.querySelector('#workspace-editor');
  const parameters = new URLSearchParams(location.search);
  const selected = parameters.get('board');
  const parentId = parameters.get('node');
  const aiImport = parameters.get('ai');
  const aiBoardApi = (location.origin === 'http://127.0.0.1:8765' ? 'http://127.0.0.1:8766' : location.origin) + '/api/ai/boards/';
  if (!home && !selected && !editor && !parameters.has('node')) return;

  if (selected) document.querySelector('[data-node-canvas]')?.setAttribute('hidden', '');
  const store = createNodeMemoStore();
  let workspaceReady = false;
  let homeLoadError;
  try {
    await store.initialize();
    workspaceReady = true;
  } catch (error) {
    if (!home) {
      const target = document.querySelector('#workspace-editor-status, #workspace-canvas-status');
      target.hidden = false;
      target.textContent = error.message;
      document.querySelector('[data-node-canvas]')?.setAttribute('hidden', '');
      return;
    }
    homeLoadError = error.message;
  }

  function boardPage(page, node, child) {
    const query = new URLSearchParams({ board: selected });
    if (node !== undefined) query.set('node', node);
    if (child !== undefined) query.set('child', child);
    return '../' + page + '/code.html?' + query;
  }

  function readBoards() {
    return store.list();
  }

  function validateGraph(graph) {
    const nonblank = (value) => typeof value === 'string' && value.trim().length > 0;
    if (!graph || ![1, '1.0'].includes(graph.version) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
      throw new Error('지원하는 JSON 형식은 version 1 또는 "1.0", nodes 배열, edges 배열이 필요합니다.');
    }
    const ids = new Set();
    for (const node of graph.nodes) {
      if (!node || !nonblank(node.id) || ids.has(node.id) || !nonblank(node.title ?? node.name)) {
        throw new Error('노드마다 고유한 문자열 ID와 이름이 필요합니다.');
      }
      ids.add(node.id);
    }
    for (const edge of graph.edges) {
      if (!edge || !ids.has(edge.from) || !ids.has(edge.to)) {
        throw new Error('연결선이 그래프에 없는 노드를 참조합니다.');
      }
    }
  }

  async function readAiImport() {
    if (!/^[0-9a-f]{32}$/.test(aiImport ?? '')) throw new Error('AI 작업 주소가 올바르지 않습니다.');
    const response = await fetch(aiBoardApi + aiImport, { cache: 'no-store' });
    if (!response.ok) throw new Error('AI 작업이 만료됐거나 NodeMemo 로컬 서버가 실행되지 않았습니다.');
    const job = await response.json();
    validateGraph(job.graph);
    return job;
  }

  async function finishAiImport(boardId) {
    try {
      await fetch(aiBoardApi + aiImport + '/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ board: boardId }),
      });
    } catch {
      // The browser has already stored the board; the server receipt is informational.
    }
  }

  function withAiLock(apply) {
    return navigator.locks ? navigator.locks.request('nodememo-ai-' + aiImport, apply)
      : Promise.resolve().then(apply);
  }

  function rekeyAiGraph(graph, offsetX = 0) {
    const roots = new Map(graph.nodes.map(({ id }) => [id, crypto.randomUUID()]));
    function remap(edges, ids) {
      return edges.map((edge) => ({ ...edge, id: crypto.randomUUID(), from: ids.get(edge.from), to: ids.get(edge.to) }));
    }
    const nodes = graph.nodes.map((node) => {
      const children = new Map(node.children.map(({ id }) => [id, crypto.randomUUID()]));
      return {
        ...node, id: roots.get(node.id), x: node.x + offsetX,
        children: node.children.map((child) => ({ ...child, id: children.get(child.id) })),
        childEdges: remap(node.childEdges, children),
      };
    });
    return { ...graph, nodes, edges: remap(graph.edges, roots) };
  }

  function safeFilename(name) {
    return name.replace(/[<>:"/\\|?*]/g, '_').trim().slice(0, 100) || 'nodememo';
  }

  function download(name, extension, content, type) {
    const filename = safeFilename(name);
    if (window.NodeMemoAndroid && extension === 'md') {
      window.NodeMemoAndroid.exportMarkdown(filename + '.md', content);
      return;
    }
    if (window.NodeMemoAndroid && extension === 'sqlite3') {
      window.NodeMemoAndroid.exportSqlite(filename + '.sqlite3', content);
      return;
    }
    let bytes = content;
    if (extension === 'sqlite3') {
      const binary = atob(content);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    }
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const link = document.createElement('a');
    link.href = url;
    link.download = filename + '.' + extension;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function updateBoard(expected, graph, receipt) {
    const current = readBoards().find(({ id }) => id === selected);
    if (!current) throw new Error('보드를 찾을 수 없습니다.');
    const withoutHistory = ({ nodeHistory, ...document }) => JSON.stringify(document);
    if (withoutHistory(current.graph) !== withoutHistory(expected)) {
      throw new Error('다른 화면에서 보드가 변경됐습니다. 새로고침 후 다시 시도해 주세요.');
    }
    return store.save(current, graph, receipt);
  }

  function readTags(input) {
    const values = Array.isArray(input) ? input : typeof input === 'string' ? input.split(',') : [];
    const tags = new Map();
    for (const value of values) {
      if (typeof value !== 'string') continue;
      const tag = value.normalize('NFC').trim().replace(/^#+/, '').trim();
      const key = tag.toLowerCase();
      if (tag && !tags.has(key)) tags.set(key, tag);
    }
    return [...tags.values()];
  }

  function validColor(value) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
  }

  function readableInk(color) {
    const rgb = [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16) / 255);
    const linear = rgb.map((value) => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    const luminance = linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722;
    return luminance > .179 ? '#000000' : '#ffffff';
  }

  const colorPresets = [
    ['빨강', '#dc2626'], ['장미', '#e11d48'], ['분홍', '#db2777'], ['자홍', '#c026d3'], ['보라', '#7c3aed'],
    ['주황', '#ea580c'], ['호박', '#d97706'], ['노랑', '#facc15'], ['연두', '#84cc16'], ['초록', '#16a34a'],
    ['청록', '#0d9488'], ['하늘', '#0ea5e9'], ['파랑', '#2563eb'], ['남색', '#4338ca'], ['갈색', '#92400e'],
    ['흰색', '#ffffff'], ['연회색', '#cbd5e1'], ['회색', '#64748b'], ['진회색', '#334155'], ['검정', '#171717'],
  ];

  function colorField(form) {
    const input = form.elements.color;
    const fallback = input.defaultValue;
    const reset = form.elements.defaultColor;
    const palette = form.querySelector('.color-palette');
    const swatches = colorPresets.map(([name, color]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'color-swatch';
      button.style.setProperty('--swatch', color);
      button.style.setProperty('--swatch-ink', readableInk(color));
      button.title = name + ' ' + color;
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-pressed', 'false');
      button.addEventListener('click', () => {
        input.value = color;
        reset.checked = false;
        updateSwatches();
      });
      return button;
    });
    palette.append(...swatches);
    function updateSwatches() {
      for (const [index, button] of swatches.entries()) {
        button.setAttribute('aria-pressed', String(!reset.checked && input.value === colorPresets[index][1]));
      }
    }
    input.addEventListener('input', () => {
      reset.checked = false;
      updateSwatches();
    });
    reset.addEventListener('change', () => {
      if (reset.checked) input.value = fallback;
      updateSwatches();
    });
    return {
      read: () => reset.checked ? null : validColor(input.value),
      fill: (value) => {
        const color = validColor(value);
        input.value = color ?? fallback;
        reset.checked = !color;
        updateSwatches();
      },
    };
  }

  function nodeFields(node) {
    return { title: node.title, description: node.description, tags: node.tags, color: node.color, todos: node.todos };
  }

  function childCanvas(board, parent) {
    let stored = board.graph;
    const records = workspaceChildRecords(stored, parent);
    const originals = new Map(records.map((record) => [record.key, record]));
    const knownIndexes = new Set(records.map((record) => record.index));
    const retained = Array.isArray(parent.children)
      ? parent.children.filter((_, index) => !knownIndexes.has(index)) : [];
    let keys = new Map(records.map(({ key }) => [key, key]));
    function endpoint(value) {
      return records.find(({ key, node }) => key === value || node.id === value)?.key;
    }
    const graph = {
      connectionStyle: parent.childConnectionStyle,
      nodes: records.map(({ key, node, reference }) => ({
        ...node,
        ...(reference ? {
          x: parent.childPositions?.[key]?.x,
          y: parent.childPositions?.[key]?.y,
          collapsed: parent.childPositions?.[key]?.collapsed === true,
        } : {}),
        id: key,
      })),
      edges: (Array.isArray(parent.childEdges) ? parent.childEdges : []).flatMap((edge) => {
        const from = endpoint(edge?.from);
        const to = endpoint(edge?.to);
        return from && to ? [{ ...edge, from, to }] : [];
      }),
    };
    const retainedEdges = (Array.isArray(parent.childEdges) ? parent.childEdges : [])
      .filter((edge) => !endpoint(edge?.from) || !endpoint(edge?.to));
    async function save(previous, next) {
      if (previous.nodes === next.nodes && previous.edges === next.edges) {
        const updated = workspaceUpdateParent(stored, parent.id, (node) => ({
          ...node, childConnectionStyle: next.connectionStyle,
        }));
        await updateBoard(stored, updated);
        stored = updated;
        return;
      }
      const children = [];
      const positions = {};
      const changes = new Map();
      const before = new Map(previous.nodes.map((node) => [node.id, node]));
      for (const { id, ...node } of next.nodes) {
        const original = originals.get(id);
        if (original?.reference) {
          children.push(original.node.id);
          const located = Number.isFinite(node.x) && Number.isFinite(node.y);
          if (located || node.collapsed === true) {
            positions[id] = {
              ...(located ? { x: node.x, y: node.y } : {}),
              ...(node.collapsed === true ? { collapsed: true } : {}),
            };
          }
          const prior = before.get(id) ?? stored.nodes.find(({ id }) => id === original.node.id);
          const fields = nodeFields(node);
          if (JSON.stringify(fields) !== JSON.stringify(nodeFields(prior))) {
            changes.set(original.node.id, fields);
          }
        } else {
          if (original && Object.hasOwn(original.node, 'id')) node.id = original.node.id;
          if (!original) node.id = id.slice('child:'.length);
          children.push(node);
        }
      }
      const nextParent = {
        ...stored.nodes.find(({ id }) => id === parent.id),
        children: [...children, ...retained], childConnectionStyle: next.connectionStyle,
      };
      const nextStored = { ...stored, nodes: stored.nodes.map((node) => node.id === parent.id
        ? nextParent : changes.has(node.id) ? { ...node, ...changes.get(node.id) } : node) };
      const persisted = workspaceChildRecords(nextStored, nextParent);
      const nextKeys = new Map(next.nodes.map((node, index) => [node.id, persisted[index].key]));
      nextParent.childEdges = [...next.edges.map((edge) => ({
        ...edge, from: nextKeys.get(edge.from), to: nextKeys.get(edge.to),
      })), ...retainedEdges];
      nextParent.childPositions = Object.fromEntries(Object.entries(positions).map(([key, position]) => [nextKeys.get(key), position]));
      await updateBoard(stored, nextStored);
      stored = nextStored;
      keys = nextKeys;
    }
    return {
      graph, save, open: (id) => boardPage(3, parent.id, keys.get(id) ?? id),
      historyKey: (id) => originals.get(id)?.reference
        ? workspaceNodeHistoryKey(originals.get(id).node.id)
        : workspaceNodeHistoryKey(parent.id, keys.get(id) ?? id),
      newId: () => 'child:' + crypto.randomUUID(),
    };
  }

  function renderBoard(board) {
    if (window.NodeMemoAndroid || matchMedia('(any-pointer: coarse)').matches) {
      document.documentElement.dataset.cardInput = 'touch';
    }
    const second = parameters.has('node');
    const parent = second && board?.graph.nodes.find((node) => node.id === parentId);
    const scope = parent ? childCanvas(board, parent) : {
      graph: board?.graph,
      save: updateBoard,
      open: (id) => boardPage(2, id),
      historyKey: workspaceNodeHistoryKey,
      newId: () => crypto.randomUUID(),
    };
    const nextLabel = '상세 열기';
    const previewDialog = document.querySelector('#workspace-note-preview');
    const previewHeading = document.querySelector('#workspace-note-preview-heading');
    const previewBody = document.querySelector('#workspace-node-preview-body');
    const renderMarkdown = workspaceMarkdownRenderer();
    let previewTrigger = null;
    previewDialog.addEventListener('close', () => {
      previewBody.replaceChildren();
      previewTrigger?.focus({ preventScroll: true });
      previewTrigger = null;
    });
    const back = document.querySelector('#workspace-canvas-back');
    if (second) {
      document.querySelector('#workspace-chapter').textContent = '2장';
      document.querySelector('#workspace-chapter-label').textContent = '하위 노드 캔버스';
      if (board) {
        back.href = boardPage(1);
        back.textContent = '← 1장으로 돌아가기';
      }
    }
    const canvas = document.querySelector('[data-node-canvas]');
    const heading = document.querySelector('#active-board');
    const template = canvas.querySelector('article').cloneNode(true);
    const svg = canvas.querySelector('svg');
    const line = svg.querySelector('[data-from]').cloneNode(true);
    const group = svg.querySelector('g');
    svg.removeAttribute('aria-hidden');
    const preview = line.cloneNode(false);
    preview.removeAttribute('data-from');
    preview.removeAttribute('data-to');
    preview.setAttribute('stroke-dasharray', '5 4');
    group.after(preview);
    preview.setAttribute('stroke', group.getAttribute('stroke'));
    preview.setAttribute('stroke-width', group.getAttribute('stroke-width'));
    preview.setAttribute('fill', 'none');
    preview.setAttribute('aria-hidden', 'true');
    group.replaceChildren();
    canvas.querySelectorAll('article').forEach((card) => card.remove());
    for (const id of ['demo-actions', 'demo-instructions', 'demo-footer']) {
      document.getElementById(id).hidden = true;
    }
    heading.hidden = false;
    if (!board || (second && !parent)) {
      heading.textContent = board ? '노드를 찾을 수 없습니다.' : '보드를 찾을 수 없습니다. 홈에서 다시 열어 주세요.';
      canvas.hidden = true;
      return;
    }
    heading.textContent = parent ? (parent.title ?? parent.name) : board.name;
    document.title = heading.textContent + (second ? ' · 2장' : ' · 1장') + ' · ' + appName;
    if (parent && typeof parent.description === 'string' && parent.description.trim()) {
      const summary = document.querySelector('#workspace-canvas-summary');
      summary.textContent = parent.description;
      summary.hidden = false;
    }
    if (second) document.querySelector('#workspace-add-node').textContent = '＋ 하위 노드 추가';
    canvas.closest('main').classList.add('workspace-canvas');
    document.body.classList.add('workspace-active');
    canvas.classList.add('workspace-board');
    canvas.hidden = false;

    const viewport = document.createElement('div');
    viewport.className = 'workspace-viewport';
    const editorLayout = document.createElement('div');
    editorLayout.className = 'workspace-editor-layout';
    const properties = document.querySelector('#workspace-properties');
    canvas.before(editorLayout);
    editorLayout.append(viewport, properties);
    viewport.append(canvas);
    const nodeProperties = properties.querySelector('#workspace-node-properties');
    const edgeProperties = properties.querySelector('#workspace-edge-properties');
    const propertiesForm = nodeProperties.querySelector('form');
    const edgeForm = edgeProperties.querySelector('form');
    const nodeColor = colorField(propertiesForm);
    const edgeColor = colorField(edgeForm);
    const edgeStatus = edgeProperties.querySelector('[role="status"]');
    const edgeEndpoints = edgeProperties.querySelector('#workspace-edge-endpoints');
    const propertiesTitle = propertiesForm.elements.title;
    const propertiesDescription = propertiesForm.elements.description;
    const propertiesTags = propertiesForm.elements.tags;
    const propertiesLink = nodeProperties.querySelector('[data-properties-open]');
    const propertiesDelete = properties.querySelector('[data-properties-delete]');
    const propertiesStatus = nodeProperties.querySelector('[role="status"]');
    const createdAt = nodeProperties.querySelector('[data-node-created]');
    const historyPanel = nodeProperties.querySelector('[data-node-history]');
    const historySummary = historyPanel.querySelector('summary');
    const historyEntries = historyPanel.querySelector('[data-history-entries]');
    const dateFormat = new Intl.DateTimeFormat('ko', { dateStyle: 'medium', timeStyle: 'medium' });
    const showDate = (value) => value && Number.isFinite(Date.parse(value))
      ? dateFormat.format(new Date(value)) : '알 수 없음';
    let propertiesNode = null;
    const todoTab = properties.querySelector('#node-todo-open');
    const todoPanel = properties.querySelector('#node-todo-panel');
    const todoList = todoPanel.querySelector('[data-todo-list]');
    const todoBack = todoPanel.querySelector('[data-todo-back]');
    const todoForm = todoPanel.querySelector('form');
    const dueText = todoForm.querySelector('#todo-due-text');
    const duePicker = todoForm.elements.due;
    function syncTypedDue() {
      duePicker.value = /^\d{4}-\d{2}-\d{2}$/.test(dueText.value) ? dueText.value : '';
      dueText.setCustomValidity(dueText.value === duePicker.value ? '' : '날짜를 YYYY-MM-DD 형식으로 입력해 주세요.');
    }
    dueText.addEventListener('input', syncTypedDue);
    duePicker.addEventListener('input', () => {
      dueText.value = duePicker.value;
      dueText.setCustomValidity('');
    });
    const todoSubmit = todoForm.querySelector('[type=submit]');
    const todoCancel = todoForm.querySelector('[data-todo-cancel]');
    const todoStatus = todoPanel.querySelector('[data-todo-status]');
    let showingTodos = false;
    let editingTodo = null;

    function resetTodoForm() {
      editingTodo = null;
      todoForm.reset();
      dueText.setCustomValidity('');
      todoForm.elements.title.setCustomValidity('');
      todoSubmit.textContent = '추가';
      todoCancel.hidden = true;
    }

    function saveTodos(node, todos) {
      const nodes = graph.nodes.map((entry) => entry.id === node.id ? { ...entry, todos } : entry);
      return commit({ ...graph, nodes }, node.id, todoStatus);
    }

    function renderTodos(node) {
      const todos = workspaceTodos(node);
      todoTab.textContent = '☑ 할 일 ' + todos.filter((todo) => !todo.done).length;
      todoPanel.querySelector('[data-todo-node]').textContent = node.title ?? node.name;
      todoList.replaceChildren();
      if (!showingTodos) return;
      for (const todo of todos) {
        const row = document.createElement('li');
        row.dataset.todoId = todo.id;
        const label = document.createElement('label');
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.checked = todo.done;
        const title = document.createElement('span');
        title.textContent = todo.title;
        label.append(check, title);
        const actions = document.createElement('div');
        actions.className = 'todo-row-actions';
        const date = document.createElement('time');
        if (todo.due) date.dateTime = todo.due;
        date.textContent = todo.due || '마감일 없음';
        const editTodo = document.createElement('button');
        editTodo.type = 'button';
        editTodo.textContent = '수정';
        editTodo.setAttribute('aria-label', todo.title + ' 수정');
        const removeTodo = document.createElement('button');
        removeTodo.type = 'button';
        removeTodo.textContent = '삭제';
        removeTodo.setAttribute('aria-label', todo.title + ' 삭제');
        actions.append(date, editTodo, removeTodo);
        row.append(label, actions);
        todoList.append(row);
        check.addEventListener('change', async () => {
          check.disabled = true;
          const changed = todos.map((item) => item.id === todo.id ? { ...item, done: check.checked } : item);
          if (!await saveTodos(node, changed)) {
            check.checked = todo.done;
            check.disabled = false;
          } else {
            [...todoList.children].find((item) => item.dataset.todoId === todo.id)?.querySelector('input').focus();
          }
        });
        editTodo.addEventListener('click', () => {
          editingTodo = todo.id;
          todoForm.elements.title.value = todo.title;
          todoForm.elements.due.value = todo.due || '';
          dueText.value = duePicker.value;
          dueText.setCustomValidity('');
          todoForm.elements.title.setCustomValidity('');
          todoCancel.hidden = false;
          todoSubmit.textContent = '저장';
          todoForm.elements.title.focus();
        });
        removeTodo.addEventListener('click', async () => {
          if (await saveTodos(node, todos.filter((item) => item.id !== todo.id))) {
            if (editingTodo === todo.id) resetTodoForm();
            todoForm.elements.title.focus();
          }
        });
      }
    }

    todoTab.addEventListener('click', () => {
      showingTodos = true;
      renderTodos(propertiesNode);
      updatePropertiesVisibility();
      todoBack.focus();
    });
    todoBack.addEventListener('click', () => {
      showingTodos = false;
      resetTodoForm();
      updatePropertiesVisibility();
      todoTab.focus();
    });
    todoCancel.addEventListener('click', () => {
      resetTodoForm();
      todoForm.elements.title.focus();
    });
    todoForm.elements.title.addEventListener('input', () => todoForm.elements.title.setCustomValidity(''));
    todoForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const node = propertiesNode;
      if (!node || todoSubmit.disabled) return;
      const title = todoForm.elements.title.value.trim();
      if (!title) {
        todoForm.elements.title.setCustomValidity('할 일을 입력해 주세요.');
        todoForm.elements.title.reportValidity();
        return;
      }
      const due = todoForm.elements.due.value;
      const todos = workspaceTodos(node);
      const changed = editingTodo
        ? todos.map((todo) => todo.id === editingTodo ? { ...todo, title, due } : todo)
        : [...todos, { id: crypto.randomUUID(), title, due, done: false }];
      todoSubmit.disabled = true;
      try {
        if (await saveTodos(node, changed)) {
          resetTodoForm();
          todoForm.elements.title.focus();
        }
      } finally {
        todoSubmit.disabled = false;
      }
    });

    function showNodeHistory(id) {
      const saved = readBoards().find((entry) => entry.id === selected)?.graph;
      const history = saved?.nodeHistory?.[scope.historyKey(id)];
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      createdAt.textContent = showDate(history?.createdAt);
      historySummary.textContent = '수정 이력 (' + entries.length + ')';
      historyEntries.replaceChildren();
      if (!entries.length) {
        historyEntries.textContent = '저장된 수정 이력이 없습니다.';
        return;
      }
      for (const entry of entries.slice().reverse()) {
        if (!Array.isArray(entry?.changes)) continue;
        const revision = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = showDate(entry.at) + ' · ' + entry.changes.map((change) => change?.field).join(', ');
        revision.append(summary);
        for (const change of entry.changes) {
          if (!change || typeof change.field !== 'string') continue;
          const label = document.createElement('strong');
          label.textContent = change.field;
          const delta = document.createElement('div');
          const format = (value) => typeof value === 'string' ? value || '(비어 있음)' : JSON.stringify(value);
          delta.textContent = '이전: ' + format(change.before) + '\n이후: ' + format(change.after);
          revision.append(label, delta);
        }
        historyEntries.append(revision);
      }
    }
    const controls = document.querySelector('#workspace-view-controls');
    viewport.append(controls);
    controls.hidden = false;
    const zoomLevel = document.querySelector('#workspace-zoom-level');
    const actions = document.querySelector('#workspace-actions');
    const connectionStyle = document.querySelector('#connection-style');
    actions.prepend(connectionStyle.closest('label'));
    const connectionStyles = Array.from(connectionStyle.options, (option) => option.value);
    const edit = document.querySelector('#workspace-edit-node');
    const undo = document.querySelector('#workspace-undo');
    const removeEdge = document.querySelector('#workspace-delete-edge');
    const edgeTargets = new Map();
    const tagFilter = document.querySelector('#workspace-tag-filter');
    const tagSelect = document.querySelector('#workspace-tag-select');
    const tagCount = document.querySelector('#workspace-tag-count');
    tagFilter.hidden = false;
    const redo = document.querySelector('#workspace-redo');
    const minimap = document.querySelector('#workspace-minimap');
    viewport.append(minimap);
    const markers = document.querySelector('#workspace-markers');
    const status = document.querySelector('#workspace-canvas-status');
    const empty = document.createElement('p');
    empty.className = 'text-body';
    empty.textContent = second ? '아직 하위 노드가 없습니다.' : '아직 노드가 없습니다.';
    actions.hidden = false;
    minimap.hidden = false;

    const past = [];
    const future = [];
    const cards = new Map();
    let graph = scope.graph;
    function savedConnectionStyle() {
      return connectionStyles.includes(graph.connectionStyle) ? graph.connectionStyle : connectionStyles[0];
    }
    connectionStyle.addEventListener('change', async () => {
      const next = connectionStyle.value;
      connectionStyle.value = savedConnectionStyle();
      canvas.dispatchEvent(new Event('graphlayout'));
      if (!connectionStyles.includes(next) || next === connectionStyle.value) return;
      connectionStyle.disabled = true;
      try {
        await commit({ ...graph, connectionStyle: next }, active);
      } finally {
        connectionStyle.disabled = false;
      }
    });
    let active = null;
    let selectedNodes = new Set();
    let activeEdge = null;
    let filterTag = '';
    let previousView = null;
    let matching = new Set();
    let folded = new Set();
    let drag = null;
    let saving = false;
    let pan = null;
    let connection = null;
    let portGesture = null;
    let view = { x: 0, y: 0, zoom: 1 };

    function setView(x, y, zoom) {
      view = { x, y, zoom };
      canvas.style.transform = 'translate(' + x + 'px, ' + y + 'px) scale(' + zoom + ')';
      zoomLevel.value = Math.round(zoom * 100) + '%';
      updateMinimap();
      if (connection) drawPreview(connection.point);
    }

    function zoomAt(factor, x, y) {
      const zoom = Math.max(Math.min(.15, view.zoom), Math.min(3, view.zoom * factor));
      const ratio = zoom / view.zoom;
      setView(x - (x - view.x) * ratio, y - (y - view.y) * ratio, zoom);
    }

    function visibleCard(id) {
      return !folded.has(id) && (!filterTag || matching.has(id));
    }

    function outgoingLinks() {
      const outputs = new Map();
      for (const { from, to } of graph.edges) {
        if (!outputs.has(from)) outputs.set(from, []);
        outputs.get(from).push(to);
      }
      return outputs;
    }

    function reachableNodes(ids, outputs) {
      const visited = new Set(ids);
      for (const source of visited) {
        for (const target of outputs.get(source) ?? []) visited.add(target);
      }
      return visited;
    }

    function childTodoCounter() {
      const outputs = outgoingLinks();
      const counts = new Map();
      const identity = new Map();
      if (second) {
        for (const record of workspaceChildRecords(board.graph, parent)) {
          if (record.reference) {
            identity.set(record.key, record.node);
          }
        }
      }
      for (const node of graph.nodes) {
        const key = identity.get(node.id) ?? node.id;
        counts.set(key, workspaceTodos(node).filter((todo) => !todo.done).length);
        if (second) continue;
        for (const child of workspaceChildRecords(graph, node)) {
          const target = child.reference ? child.node.id : child.node;
          if (!outputs.has(node.id)) outputs.set(node.id, []);
          outputs.get(node.id).push(target);
          if (!child.reference) counts.set(target, workspaceTodos(child.node).filter((todo) => !todo.done).length);
        }
      }
      return (id) => {
        const seen = new Set([identity.get(id) ?? id]);
        let total = 0;
        for (const child of outputs.get(id) ?? []) {
          const key = identity.get(child) ?? child;
          if (seen.has(key)) continue;
          seen.add(key);
          total += counts.get(key) ?? 0;
        }
        return total;
      };
    }

    function foldedNodes() {
      const collapsed = graph.nodes.filter((node) => node.collapsed === true);
      if (!collapsed.length) return new Set();
      const outputs = outgoingLinks();
      const reach = new Map(collapsed.map(({ id }) => [id, reachableNodes([id], outputs)]));
      const order = new Map(collapsed.map(({ id }, index) => [id, index]));
      const hidden = new Set();
      for (const [id, descendants] of reach) {
        for (const target of descendants) {
          if (id === target) continue;
          const sameCycle = reach.get(target)?.has(id);
          if (!sameCycle || order.get(id) < order.get(target)) hidden.add(target);
        }
      }
      return hidden;
    }

    function applyVisibility() {
      matching = new Set(graph.nodes.filter((node) =>
        readTags(node.tags).some((tag) => tag.toLowerCase() === filterTag)).map((node) => node.id));
      for (const [id, card] of cards) {
        card.classList.toggle('is-view-hidden', !visibleCard(id));
      }
      for (const [edge, hit] of edgeTargets) {
        const hidden = !visibleCard(edge.from) || !visibleCard(edge.to);
        hit.classList.toggle('is-view-hidden', hidden);
        hit.nextElementSibling.classList.toggle('is-view-hidden', hidden);
      }
      if (activeEdge && (!visibleCard(activeEdge.from) || !visibleCard(activeEdge.to))) setActiveEdge(null);
      const visibleSelection = [...selectedNodes].filter(visibleCard);
      if (visibleSelection.length !== selectedNodes.size) {
        select(visibleSelection.includes(active) ? active : visibleSelection.at(-1) ?? null, visibleSelection);
      }
      tagCount.value = filterTag ? [...matching].filter(visibleCard).length + '개' : '';
    }

    function updateTagOptions() {
      const tags = new Map();
      for (const node of graph.nodes) {
        for (const tag of readTags(node.tags)) {
          const key = tag.toLowerCase();
          if (!tags.has(key)) tags.set(key, tag);
        }
      }
      tagSelect.options.length = 1;
      for (const [key, label] of tags) tagSelect.add(new Option('#' + label, key));
      if (filterTag && !tags.has(filterTag)) tagSelect.add(new Option('#' + filterTag, filterTag));
      tagSelect.value = filterTag;
    }

    tagSelect.addEventListener('change', () => {
      cancelConnection();
      if (!filterTag && tagSelect.value) previousView = view;
      filterTag = tagSelect.value;
      applyVisibility();
      if (filterTag) fit();
      else if (previousView) {
        const { x, y, zoom } = previousView;
        previousView = null;
        setView(x, y, zoom);
      }
      updateMinimap();
    });

    function cardBounds() {
      if (!cards.size || (filterTag && !matching.size)) return null;
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      for (const [id, card] of cards) {
        if (!visibleCard(id)) continue;
        left = Math.min(left, card.offsetLeft);
        top = Math.min(top, card.offsetTop);
        right = Math.max(right, card.offsetLeft + card.offsetWidth);
        bottom = Math.max(bottom, card.offsetTop + card.offsetHeight);
      }
      return Number.isFinite(left) ? { left, top, right, bottom } : null;
    }

    function fit() {
      const bounds = cardBounds();
      if (!bounds) {
        setView(0, 0, 1);
        return;
      }
      const zoom = Math.min(1, (viewport.clientWidth - 48) / (bounds.right - bounds.left),
        (viewport.clientHeight - 48) / (bounds.bottom - bounds.top));
      setView(
        (viewport.clientWidth - (bounds.left + bounds.right) * zoom) / 2,
        (viewport.clientHeight - (bounds.top + bounds.bottom) * zoom) / 2,
        zoom,
      );
    }

    const zoomFromCenter = (factor) => zoomAt(factor, viewport.clientWidth / 2, viewport.clientHeight / 2);
    document.querySelector('#workspace-zoom-in').addEventListener('click', () => zoomFromCenter(1.2));
    document.querySelector('#workspace-zoom-out').addEventListener('click', () => zoomFromCenter(1 / 1.2));
    document.querySelector('#workspace-fit').addEventListener('click', fit);
    viewport.addEventListener('wheel', (event) => {
      if (drag || pan || portGesture || event.target.closest('#workspace-view-controls')) return;
      event.preventDefault();
      const bounds = viewport.getBoundingClientRect();
      zoomAt(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - bounds.left, event.clientY - bounds.top);
    }, { passive: false });
    viewport.addEventListener('pointerdown', (event) => {
      if (!event.isPrimary || drag || event.target.closest('#workspace-minimap, #workspace-view-controls, .workspace-edge-hit') ||
          (event.button !== 1 && (event.button !== 0 || event.target.closest('article')))) return;
      event.preventDefault();
      cancelConnection();
      setActiveEdge(null);
      select(null);
      viewport.setPointerCapture(event.pointerId);
      pan = { x: event.clientX, y: event.clientY, startX: view.x, startY: view.y };
      viewport.classList.add('is-panning');
    });
    viewport.addEventListener('pointermove', (event) => {
      if (!pan || !event.isPrimary) return;
      setView(pan.startX + event.clientX - pan.x, pan.startY + event.clientY - pan.y, view.zoom);
    });
    viewport.addEventListener('lostpointercapture', () => {
      pan = null;
      viewport.classList.remove('is-panning');
    });

    function cancelConnection() {
      cards.get(connection?.from)?.querySelector('[data-port="output"]').setAttribute('aria-pressed', 'false');
      preview.removeAttribute('d');
      connection = null;
    }

    function drawPreview(point) {
      const source = cards.get(connection.from).querySelector('[data-port="output"]').getBoundingClientRect();
      const bounds = svg.getBoundingClientRect();
      const x = (source.left + source.width / 2 - bounds.left) / view.zoom;
      const y = (source.top + source.height / 2 - bounds.top) / view.zoom;
      const endX = (point.clientX - bounds.left) / view.zoom;
      const endY = (point.clientY - bounds.top) / view.zoom;
      preview.setAttribute('d', 'M ' + x + ' ' + y + ' L ' + endX + ' ' + endY);
    }

    function startConnection(id, port) {
      cancelConnection();
      status.hidden = true;
      const bounds = port.getBoundingClientRect();
      connection = { from: id, point: { clientX: bounds.left + bounds.width / 2, clientY: bounds.bottom } };
      port.setAttribute('aria-pressed', 'true');
      drawPreview(connection.point);
    }

    async function connectTo(id) {
      if (!connection) return;
      const from = connection.from;
      cancelConnection();
      if (from === id || graph.edges.some((edge) => edge.from === from && edge.to === id)) {
        status.textContent = from === id ? '같은 노드에는 연결할 수 없습니다.' : '이미 연결된 포트입니다.';
        status.hidden = false;
        return;
      }
      const edge = { id: crypto.randomUUID(), from, to: id };
      if (await commit({ ...graph, edges: [...graph.edges, edge] }, id)) {
        cards.get(id).querySelector('[data-port="input"]').focus({ preventScroll: true });
      }
    }

    viewport.addEventListener('pointermove', (event) => {
      if (!connection) return;
      connection.point = { clientX: event.clientX, clientY: event.clientY };
      drawPreview(connection.point);
    });

    function updatePropertiesVisibility() {
      const wasHidden = properties.hidden;
      properties.hidden = !active && !activeEdge;
      nodeProperties.hidden = !active || showingTodos;
      todoTab.hidden = !active || showingTodos;
      todoTab.setAttribute('aria-expanded', String(Boolean(active && showingTodos)));
      todoPanel.hidden = !active || !showingTodos;
      edgeProperties.hidden = !activeEdge;
      properties.setAttribute('aria-label', activeEdge ? '연결선 속성' : '노드 속성');
      if (wasHidden !== properties.hidden) canvas.dispatchEvent(new Event('graphlayout'));
    }

    function setActiveEdge(edge) {
      const changed = activeEdge !== edge;
      const previous = edgeTargets.get(activeEdge);
      previous?.setAttribute('aria-pressed', 'false');
      previous?.nextElementSibling.classList.remove('text-primary');
      activeEdge = edge;
      const current = edgeTargets.get(activeEdge);
      current?.setAttribute('aria-pressed', 'true');
      current?.nextElementSibling.classList.add('text-primary');
      removeEdge.disabled = edge === null;
      if (changed && edge) {
        edgeColor.fill(edge.color);
        const title = (id) => cards.get(id)?.querySelector('h2').textContent ?? id;
        edgeEndpoints.textContent = title(edge.from) + ' → ' + title(edge.to);
        edgeStatus.textContent = '';
      }
      updatePropertiesVisibility();
    }

    function select(id, ids = id === null ? [] : [id]) {
      if (id !== null) setActiveEdge(null);
      active = id;
      selectedNodes = new Set(ids);
      edit.disabled = id === null;
      const node = graph.nodes.find((entry) => entry.id === id);

      if (node !== propertiesNode) {
        if (node?.id !== propertiesNode?.id) {
          historyPanel.open = false;
          resetTodoForm();
          todoStatus.hidden = true;
        }
        propertiesNode = node;
        propertiesStatus.textContent = '';
        if (node) {
          propertiesTitle.value = node.title ?? node.name;
          propertiesDescription.value = typeof node.description === 'string' ? node.description : '';
          propertiesTags.value = readTags(node.tags).join(', ');
          nodeColor.fill(node.color);
          propertiesLink.href = scope.open(node.id);
          renderTodos(node);
        }
      }
      if (node) showNodeHistory(id);
      updatePropertiesVisibility();
      for (const [nodeId, card] of cards) {
        const selected = selectedNodes.has(nodeId);
        card.classList.toggle('is-selected', selected);
        card.querySelector('.workspace-node-grip').setAttribute('aria-pressed', String(selected));
      }
      updateMinimap();
    }

    function toggleSelection(id) {
      const ids = new Set(selectedNodes);
      if (ids.has(id)) {
        ids.delete(id);
        select(active === id ? [...ids].at(-1) ?? null : active, ids);
      } else {
        ids.add(id);
        select(id, ids);
      }
    }

    function updateMinimap() {
      const width = viewport.clientWidth / view.zoom;
      const height = viewport.clientHeight / view.zoom;
      const x = -view.x / view.zoom;
      const y = -view.y / view.zoom;
      const bounds = cardBounds();
      const left = Math.min(x, bounds?.left ?? x);
      const top = Math.min(y, bounds?.top ?? y);
      const right = Math.max(x + width, bounds?.right ?? x + width);
      const bottom = Math.max(y + height, bounds?.bottom ?? y + height);
      const measure = (value, span) => 100 * value / Math.max(1, span) + '%';
      function plot(element, px, py, w, h) {
        element.style.left = measure(px - left, right - left);
        element.style.top = measure(py - top, bottom - top);
        element.style.width = measure(w, right - left);
        element.style.height = measure(h, bottom - top);
      }
      const frame = document.createElement('span');
      frame.id = 'workspace-map-view';
      frame.className = 'text-body';
      frame.setAttribute('aria-hidden', 'true');
      plot(frame, x, y, width, height);
      markers.replaceChildren(frame);
      for (const [id, card] of cards) {
        if (!visibleCard(id)) continue;
        const marker = document.createElement('button');
        marker.type = 'button';
        marker.setAttribute('aria-label', card.querySelector('h2').textContent + ' 위치로 이동');
        marker.setAttribute('aria-pressed', String(selectedNodes.has(id)));
        plot(marker, card.offsetLeft, card.offsetTop, card.offsetWidth, card.offsetHeight);
        marker.addEventListener('click', () => {
          select(id);
          setView(viewport.clientWidth / 2 - (card.offsetLeft + card.offsetWidth / 2) * view.zoom,
            viewport.clientHeight / 2 - (card.offsetTop + card.offsetHeight / 2) * view.zoom, view.zoom);
          card.querySelector('.workspace-node-grip').focus({ preventScroll: true });
        });
        markers.append(marker);
      }
    }

    function dragPositions(id, includeChildren) {
      const selected = selectedNodes.has(id) ? selectedNodes : [id];
      const ids = includeChildren ? reachableNodes(selected, outgoingLinks()) : selected;
      const positions = new Map();
      for (const target of ids) {
        const card = cards.get(target);
        if (card) positions.set(target, { x: card.offsetLeft, y: card.offsetTop });
      }
      return positions;
    }

    function place(card, position) {
      card.style.left = position.x + 'px';
      card.style.top = position.y + 'px';
    }

    function refreshGeometry() {
      canvas.dispatchEvent(new Event('graphlayout'));
      updateMinimap();
    }

    function layout() {
      let y = 24;
      for (const node of graph.nodes) {
        const card = cards.get(node.id);
        const positioned = Number.isFinite(node.x) && Number.isFinite(node.y);
        place(card, positioned ? node : { x: 24, y });
        y = Math.max(y, card.offsetTop + card.offsetHeight) + 56;
      }
      refreshGeometry();
    }

    function render() {
      connectionStyle.value = savedConnectionStyle();
      cancelConnection();
      for (const card of cards.values()) card.remove();
      cards.clear();
      group.replaceChildren();
      edgeTargets.clear();
      empty.remove();
      if (!graph.nodes.length) canvas.append(empty);
      const childPending = childTodoCounter();
      for (const node of graph.nodes) {
        const card = template.cloneNode(true);
        card.dataset.nodeId = node.id;
        const color = validColor(node.color);
        if (color) {
          card.setAttribute('data-custom-color', '');
          card.style.backgroundColor = color;
          card.style.setProperty('--workspace-node-ink', readableInk(color));
        }
        const title = card.querySelector('h2');
        title.textContent = node.title ?? node.name;
        mountWorkspacePorts(card, node.id, title.textContent, {
          root: canvas, active: () => connection?.from, start: startConnection, connect: connectTo,
          cancel: cancelConnection, drop: addAtConnectionDrop, gesture: (active) => { portGesture = active; },
        });
        const category = title.previousElementSibling;
        if (typeof node.category === 'string' && node.category.trim()) category.textContent = node.category;
        else category.remove();
        const header = title.closest('a');
        const grip = document.createElement('button');
        grip.type = 'button';
        grip.className = 'workspace-node-grip';
        if (category.parentElement) grip.append(category);
        grip.append(title);
        header.replaceWith(grip);
        const body = card.querySelector('a');
        const description = document.createElement('p');
        description.className = 'text-body whitespace-pre-wrap';
        description.textContent = typeof node.description === 'string' ? node.description : '';
        body.replaceWith(description);
        description.hidden = !description.textContent;
        const pendingCount = workspaceTodos(node).filter((todo) => !todo.done).length;
        const badges = document.createElement('div');
        badges.className = 'node-todo-badges';
        for (const [count, child] of [[childPending(node.id), true], [pendingCount, false]]) {
          if (!count) continue;
          const label = (child ? '직계 자식 노드의 남은 할 일 ' : '남은 할 일 ') + count + '개';
          const badge = document.createElement('span');
          badge.className = child ? 'node-todo-badge node-child-todo-badge' : 'node-todo-badge';
          badge.setAttribute('role', 'img');
          badge.setAttribute('aria-label', label);
          badge.title = label;
          badge.textContent = String(count);
          badges.append(badge);
        }
        if (badges.childElementCount) card.append(badges);
        const tags = readTags(node.tags);
        if (tags.length) {
          const list = document.createElement('ul');
          list.className = 'flex min-w-0 flex-wrap gap-xxs';
          list.setAttribute('aria-label', '해시태그');
          for (const tag of tags) {
            const item = document.createElement('li');
            item.className = 'max-w-full rounded-sm border border-hairline bg-surface-elevated px-xs py-xxs text-caption text-primary';
            item.textContent = '#' + tag;
            list.append(item);
          }
          card.append(list);
        }
        const open = propertiesLink.cloneNode(true);
        open.removeAttribute('data-properties-open');
        open.dataset.nodeOpen = '';
        open.href = scope.open(node.id);
        open.setAttribute('aria-label', title.textContent + ' ' + nextLabel);
        const remove = card.querySelector('[aria-label="노드 삭제"]');
        remove.removeAttribute('onclick');
        remove.setAttribute('data-delete-node', '');
        remove.setAttribute('aria-label', title.textContent + ' 삭제');
        remove.addEventListener('click', () => deleteNode(node.id));
        const actions = document.createElement('div');
        actions.className = 'workspace-card-actions';
        grip.before(actions);
        const documents = [node, ...(second ? [] : workspaceChildRecords(graph, node).map((record) => record.node))]
          .filter((entry) => workspaceSavedMarkdown(entry).trim());
        const previewButton = remove.cloneNode(false);
        previewButton.removeAttribute('data-delete-node');
        previewButton.dataset.previewNode = '';
        previewButton.disabled = documents.length === 0;
        previewButton.title = previewButton.disabled ? '저장된 Markdown 문서가 없습니다' : '상세 보기';
        previewButton.setAttribute('aria-label', title.textContent + ' ' + previewButton.title);
        previewButton.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M1 8s2.5-4 7-4 7 4 7 4-2.5 4-7 4-7-4-7-4Z"/><circle cx="8" cy="8" r="1.6"/></svg>';
        previewButton.addEventListener('click', () => {
          previewTrigger = previewButton;
          previewHeading.textContent = title.textContent;
          previewBody.replaceChildren(...documents.map((entry) => {
            const section = document.createElement('section');
            const body = document.createElement('div');
            body.className = 'workspace-markdown-preview';
            body.innerHTML = renderMarkdown(workspaceSavedMarkdown(entry), workspaceAttachments(entry));
            if (entry !== node) {
              const heading = document.createElement('h3');
              heading.textContent = entry.title ?? entry.name;
              section.append(heading);
            }
            section.append(body);
            return section;
          }));
          previewDialog.showModal();
        });
        const collapse = remove.cloneNode(false);
        collapse.removeAttribute('data-delete-node');
        collapse.dataset.collapseNode = '';
        const collapsed = node.collapsed === true;
        collapse.setAttribute('aria-expanded', String(!collapsed));
        collapse.setAttribute('aria-label', title.textContent + (collapsed ? ' 하위 노드 복원' : ' 하위 노드 최소화'));
        collapse.title = collapsed ? '하위 노드 복원' : '하위 노드 최소화';
        collapse.innerHTML = collapsed
          ? '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" aria-hidden="true"><rect x="3" y="5" width="8" height="8" rx="1"/><path d="M5 3h7a1 1 0 0 1 1 1v7"/></svg>'
          : '<svg viewBox="0 0 16 16" width="16" height="16" stroke="currentColor" aria-hidden="true"><path d="M3 8h10"/></svg>';
        collapse.addEventListener('click', () => toggleCollapsed(node));
        actions.append(open, previewButton, collapse, remove);
        let movedByPointer = false;
        grip.addEventListener('click', (event) => {
          if (event.detail !== 0) return;
          if (event.ctrlKey || event.altKey) toggleSelection(node.id);
          else select(node.id);
        });
        card.addEventListener('dblclick', (event) => {
          const control = event.target.closest('button, a');
          if (saving || movedByPointer || event.ctrlKey || event.altKey || (control && control !== grip)) return;
          location.assign(open.href);
        });
        card.addEventListener('pointerdown', (event) => {
          const control = event.target.closest('button, a');
          if (saving || event.button !== 0 || !event.isPrimary || (control && control !== grip)) return;
          movedByPointer = false;
          cancelConnection();
          event.target.setPointerCapture(event.pointerId);
          drag = {
            card, x: event.clientX, y: event.clientY,
            origins: dragPositions(node.id, event.ctrlKey),
            toggle: event.ctrlKey || event.altKey, moved: false,
          };
        });
        card.addEventListener('pointermove', (event) => {
          if (drag?.card !== card) return;
          const dx = event.clientX - drag.x;
          const dy = event.clientY - drag.y;
          if (!drag.moved && Math.hypot(dx, dy) < 4) return;
          drag.moved = true;
          movedByPointer = true;
          const deltaX = Math.round(dx / view.zoom);
          const deltaY = Math.round(dy / view.zoom);
          for (const [id, origin] of drag.origins) {
            place(cards.get(id), { x: origin.x + deltaX, y: origin.y + deltaY });
          }
          refreshGeometry();
        });
        card.addEventListener('pointercancel', () => {
          if (drag?.card !== card) return;
          drag = null;
          layout();
        });
        card.addEventListener('pointerup', async () => {
          if (drag?.card !== card) return;
          if (!drag.moved) {
            const toggle = drag.toggle;
            drag = null;
            if (toggle) toggleSelection(node.id);
            else select(node.id);
            return;
          }
          const positions = new Map();
          for (const [id, origin] of drag.origins) {
            const movedCard = cards.get(id);
            const position = { x: movedCard.offsetLeft, y: movedCard.offsetTop };
            if (position.x !== origin.x || position.y !== origin.y) positions.set(id, position);
          }
          drag = null;
          if (!positions.size) return;
          if (await moveNodes(positions, node.id)) focusSelection();
          else layout();
        });
        cards.set(node.id, card);
        canvas.append(card);
      }
      for (const edge of graph.edges) {
        const path = line.cloneNode(true);
        path.dataset.from = edge.from;
        path.dataset.to = edge.to;
        const color = validColor(edge.color);
        if (color) path.setAttribute('stroke', color);
        path.setAttribute('aria-hidden', 'true');
        const hit = document.createElementNS(svg.namespaceURI, 'path');
        hit.setAttribute('class', 'workspace-edge-hit');
        hit.setAttribute('role', 'button');
        hit.setAttribute('tabindex', '0');
        hit.setAttribute('aria-pressed', 'false');
        const source = cards.get(edge.from)?.querySelector('h2').textContent;
        const target = cards.get(edge.to)?.querySelector('h2').textContent;
        hit.setAttribute('aria-label', source + ' → ' + target + ' 연결선');
        function selectEdge() {
          cancelConnection();
          select(null);
          setActiveEdge(edge);
          hit.focus({ preventScroll: true });
        }
        hit.addEventListener('click', selectEdge);
        hit.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            selectEdge();
          }
        });
        edgeTargets.set(edge, hit);
        group.append(hit, path);
      }
      setActiveEdge(edgeTargets.has(activeEdge) ? activeEdge : null);
      folded = foldedNodes();
      updateTagOptions();
      applyVisibility();
      layout();
      const ids = [...selectedNodes].filter((id) => cards.has(id) && visibleCard(id));
      select(ids.includes(active) ? active : ids.at(-1) ?? null, ids);
      undo.disabled = !past.length;
      redo.disabled = !future.length;
    }

    async function save(next, error = status, receipt) {
      if (saving) {
        error.textContent = '이전 변경 사항을 저장하는 중입니다. 잠시 뒤 다시 시도해 주세요.';
        error.hidden = false;
        return false;
      }
      saving = true;
      try {
        await scope.save(graph, next, receipt);
        error.hidden = true;
        return true;
      } catch (failure) {
        error.textContent = failure.message;
        error.hidden = false;
        return false;
      } finally {
        saving = false;
      }
    }

    async function commit(next, nextActive, error, receipt) {
      if (!await save(next, error, receipt)) return false;
      past.push(graph);
      future.length = 0;
      graph = next;
      if (nextActive === null) selectedNodes.clear();
      else if (!selectedNodes.has(nextActive)) selectedNodes = new Set([nextActive]);
      active = nextActive;
      render();
      return true;
    }

    function moveNodes(positions, selectedId) {
      const nodes = graph.nodes.map((node) => positions.has(node.id) ? { ...node, ...positions.get(node.id) } : node);
      return commit({ ...graph, nodes }, selectedId);
    }

    function moveNode(id, x, y) {
      return moveNodes(new Map([[id, { x, y }]]), id);
    }

    function focusSelection() {
      const card = cards.get(active);
      (card?.querySelector('.workspace-node-grip') ?? actions.querySelector('#workspace-add-node')).focus({ preventScroll: true });
    }

    async function toggleCollapsed(node) {
      const nodes = graph.nodes.map((entry) => entry === node
        ? { ...entry, collapsed: entry.collapsed === true ? undefined : true } : entry);
      if (await commit({ ...graph, nodes }, node.id)) {
        cards.get(node.id)?.querySelector('[data-collapse-node]').focus({ preventScroll: true });
      }
    }

    async function deleteNode(id) {
      const node = graph.nodes.find((entry) => entry.id === id);
      if (!node || !window.confirm('“' + (node.title ?? node.name) + '” 노드와 연결선을 삭제할까요?')) return;
      const next = {
        ...graph,
        nodes: graph.nodes.filter((entry) => entry.id !== id).map((entry) =>
          Array.isArray(entry.children) && entry.children.includes(id)
            ? { ...entry, children: entry.children.filter((child) => child !== id) }
            : entry),
        edges: graph.edges.filter((edge) => edge.from !== id && edge.to !== id),
      };
      if (await commit(next, active === id ? null : active)) focusSelection();
    }

    async function restore(from, to) {
      const next = from.at(-1);
      if (!next || !await save(next)) return;
      from.pop();
      to.push(graph);
      graph = next;
      render();
      focusSelection();
    }

    async function deleteSelectedEdge() {
      if (!activeEdge) return;
      const next = { ...graph, edges: graph.edges.filter((edge) => edge !== activeEdge) };
      if (await commit(next, null)) focusSelection();
    }

    removeEdge.addEventListener('click', deleteSelectedEdge);
    undo.addEventListener('click', () => restore(past, future));
    redo.addEventListener('click', () => restore(future, past));
    window.addEventListener('resize', layout);
    const nodeClipboardType = 'application/x-nodememo-node+json';
    function editingText() {
      return document.activeElement?.closest('input, textarea, select, [contenteditable], dialog');
    }

    function copyNode(node) {
      if (second || !Array.isArray(node.children)) return node;
      const records = workspaceChildRecords(graph, node);
      const keys = new Map(records.map(({ key }) => [key, crypto.randomUUID()]));
      const findChild = (id) => records.find(({ key, node: child }) => key === id || child.id === id);
      const children = records.map(({ key, node: child, reference }) => {
        if (!reference) return { ...child, id: keys.get(key) };
        const { x, y, ...details } = child;
        return { ...details, ...node.childPositions?.[key], id: keys.get(key) };
      });
      const childEdges = (Array.isArray(node.childEdges) ? node.childEdges : []).flatMap((edge) => {
        const from = keys.get(findChild(edge?.from)?.key);
        const to = keys.get(findChild(edge?.to)?.key);
        return from && to ? [{ ...edge, id: crypto.randomUUID(), from: 'child:' + from, to: 'child:' + to }] : [];
      });
      const { childPositions, ...details } = node;
      return { ...details, children, childEdges };
    }

    document.addEventListener('copy', (event) => {
      if (!active || editingText() || !window.getSelection()?.isCollapsed || !event.clipboardData) return;
      const current = graph.nodes.find(({ id }) => id === active);
      const card = cards.get(active);
      if (!current || !card) return;
      const payload = { board: selected, chapter: second ? 2 : 1, node: copyNode(current),
        x: card.offsetLeft, y: card.offsetTop };
      event.clipboardData.setData(nodeClipboardType, JSON.stringify(payload));
      event.preventDefault();
    });

    document.addEventListener('paste', async (event) => {
      if (editingText() || !event.clipboardData) return;
      const raw = event.clipboardData.getData(nodeClipboardType);
      if (!raw) return;
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        return;
      }
      const node = payload?.node;
      const title = node?.title ?? node?.name;
      if (payload?.board !== selected || payload.chapter !== (second ? 2 : 1) ||
          typeof title !== 'string' || !title.trim() ||
          !Number.isFinite(payload.x) || !Number.isFinite(payload.y)) return;
      event.preventDefault();
      const positions = new Set(Array.from(cards.values(), (card) => card.offsetLeft + ':' + card.offsetTop));
      let x = payload.x + 24;
      let y = payload.y + 24;
      while (positions.has(x + ':' + y)) {
        x += 24;
        y += 24;
      }
      const copy = { ...copyNode(node), id: scope.newId(), x, y };
      if (await commit({ ...graph, nodes: [...graph.nodes, copy] }, copy.id)) focusSelection();
    });

    document.addEventListener('keydown', async (event) => {
      if (event.defaultPrevented || event.target.closest('input, textarea, select, summary, [contenteditable], dialog') ||
          document.querySelector('dialog[open]')) return;
      const key = event.key.toLowerCase();
      if (key === 'escape' && (connection || activeEdge)) {
        event.preventDefault();
        cancelConnection();
        setActiveEdge(null);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && (key === 'z' || key === 'y')) {
        event.preventDefault();
        if (key === 'y' || event.shiftKey) restore(future, past);
        else restore(past, future);
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (activeEdge && event.key === 'Delete') {
        event.preventDefault();
        deleteSelectedEdge();
        return;
      }
      if (!active || event.target.closest('#node-todo-panel, #node-todo-open')) return;
      if (event.key === 'Delete') {
        event.preventDefault();
        deleteNode(active);
      }
      const offsets = { ArrowUp: [0, -12], ArrowDown: [0, 12], ArrowLeft: [-12, 0], ArrowRight: [12, 0] };
      const offset = offsets[event.key];
      if (!offset) return;
      event.preventDefault();
      const card = cards.get(active);
      const destination = { x: card.offsetLeft + offset[0], y: card.offsetTop + offset[1] };
      if ((destination.x !== card.offsetLeft || destination.y !== card.offsetTop) &&
          await moveNode(active, destination.x, destination.y)) focusSelection();
    });

    const add = document.querySelector('#workspace-add-node');
    const dialog = document.querySelector('#workspace-node-dialog');
    const form = document.querySelector('#workspace-node-form');
    const name = document.querySelector('#workspace-node-name');
    const description = document.querySelector('#workspace-node-description');
    const tagsInput = document.querySelector('#workspace-node-tags');
    const error = document.querySelector('#workspace-node-error');
    const formHeading = document.querySelector('#workspace-node-heading');
    let pendingConnection = null;

    function addAtConnectionDrop(from, event, element) {
      if (!element || !viewport.contains(element) ||
          element.closest('article, #workspace-minimap, #workspace-view-controls, .workspace-edge-hit')) return;
      const bounds = canvas.getBoundingClientRect();
      openNodeForm({
        from,
        x: Math.round((event.clientX - bounds.left) / view.zoom - cards.get(from).offsetWidth / 2),
        y: Math.round((event.clientY - bounds.top) / view.zoom + 8),
      });
    }

    function openNodeForm(connectionDrop = null) {
      pendingConnection = connectionDrop;
      formHeading.textContent = pendingConnection ? '연결된 하위 노드 추가' : '새 노드 추가';
      form.reset();
      name.setCustomValidity('');
      error.hidden = true;
      dialog.showModal();
    }
    add.addEventListener('click', () => openNodeForm());
    edit.addEventListener('click', () => {
      showingTodos = false;
      updatePropertiesVisibility();
      propertiesTitle.focus();
    });
    propertiesDelete.addEventListener('click', () => { if (active) deleteNode(active); });
    propertiesForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!active) return;
      const title = propertiesTitle.value.trim();
      if (!title) {
        propertiesStatus.textContent = '노드 이름을 입력해 주세요.';
        return;
      }
      const description = propertiesDescription.value.trim();
      const tags = readTags(propertiesTags.value);
      const color = nodeColor.read();
      const current = graph.nodes.find((node) => node.id === active);
      if (title === (current.title ?? current.name) && description === (current.description ?? '') &&
          JSON.stringify(tags) === JSON.stringify(readTags(current.tags)) && color === validColor(current.color)) return;
      const nodes = graph.nodes.map((node) => node.id === active ? { ...node, title, description, tags, color: color ?? undefined } : node);
      if (await commit({ ...graph, nodes }, active, propertiesStatus)) {
        propertiesStatus.hidden = false;
        propertiesStatus.textContent = '저장했습니다.';
      }
    });
    edgeForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!activeEdge) return;
      const color = edgeColor.read();
      if (color === validColor(activeEdge.color)) return;
      const updated = { ...activeEdge, color: color ?? undefined };
      const edges = graph.edges.map((edge) => edge === activeEdge ? updated : edge);
      if (await commit({ ...graph, edges }, null, edgeStatus)) {
        setActiveEdge(updated);
        edgeStatus.hidden = false;
        edgeStatus.textContent = '저장했습니다.';
      }
    });
    name.addEventListener('input', () => name.setCustomValidity(''));
    document.querySelector('#workspace-node-cancel').addEventListener('click', () => dialog.close());
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const title = name.value.trim();
      if (!title) {
        name.setCustomValidity('노드 이름을 입력해 주세요.');
        name.reportValidity();
        return;
      }
      const first = !pendingConnection && graph.nodes.length === 0;
      const top = first ? viewport.clientHeight * .16 : 32;
      const cardWidth = Math.min(parseFloat(getComputedStyle(editorLayout).getPropertyValue('--workspace-card-width')),
        viewport.clientWidth - 24);
      const x = pendingConnection?.x ?? Math.round(first
        ? (viewport.clientWidth / 2 - view.x) / view.zoom - cardWidth / 2
        : (32 - view.x) / view.zoom);
      let y = pendingConnection?.y ?? Math.round((top - view.y) / view.zoom);
      if (!pendingConnection) {
        for (const card of Array.from(cards.values()).sort((a, b) => a.offsetTop - b.offsetTop)) {
          const overlapsHorizontally = x < card.offsetLeft + card.offsetWidth && x + card.offsetWidth > card.offsetLeft;
          if (overlapsHorizontally && y < card.offsetTop + card.offsetHeight + 36) {
            y = card.offsetTop + card.offsetHeight + 36;
          }
        }
      }
      const node = {
        id: scope.newId(),
        title,
        description: description.value.trim(),
        tags: readTags(tagsInput.value),
        x,
        y,
      };
      const edges = pendingConnection
        ? [...graph.edges, { id: crypto.randomUUID(), from: pendingConnection.from, to: node.id }]
        : graph.edges;
      if (await commit({ ...graph, nodes: [...graph.nodes, node], edges }, node.id, error)) {
        pendingConnection = null;
        dialog.close();
        const card = cards.get(node.id);
        if (first) {
          setView(viewport.clientWidth / 2 - (x + card.offsetWidth / 2) * view.zoom,
            viewport.clientHeight * .16 - y * view.zoom, view.zoom);
        } else if ((y + card.offsetHeight) * view.zoom + view.y > viewport.clientHeight - 16) {
          setView(view.x, 32 - y * view.zoom, view.zoom);
        }
        focusSelection();
      }
    });
    render();
    const initial = cardBounds();
    if (initial && (initial.left < 0 || initial.top < 0 || initial.right > viewport.clientWidth || initial.bottom > viewport.clientHeight)) fit();
    const requestedNode = parameters.get('focus');
    const requestedCard = cards.get(requestedNode);
    if (requestedCard) {
      folded.delete(requestedNode);
      applyVisibility();
      select(requestedNode);
      setView(viewport.clientWidth / 2 - (requestedCard.offsetLeft + requestedCard.offsetWidth / 2) * view.zoom,
        viewport.clientHeight / 2 - (requestedCard.offsetTop + requestedCard.offsetHeight / 2) * view.zoom, view.zoom);
      document.querySelector('#node-todo-open').click();
    }
    if (aiImport && !second) {
      async function applyAiImport() {
        try {
          const job = await readAiImport();
          if (job.board !== selected) throw new Error('이 AI 작업의 대상 보드가 다릅니다.');
          const applied = await withAiLock(async () => {
            await store.refresh();
            const latest = readBoards().find(({ id }) => id === selected);
            if (latest?.aiImports?.includes(aiImport)) return true;
            const bounds = cardBounds();
            const left = Math.min(...job.graph.nodes.map((node) => node.x));
            const imported = rekeyAiGraph(job.graph, bounds ? bounds.right + 96 - left : 0);
            const next = { ...graph, nodes: [...graph.nodes, ...imported.nodes], edges: [...graph.edges, ...imported.edges] };
            if (!await commit(next, null, status, aiImport)) return false;
            fit();
            return true;
          });
          if (applied) {
            const current = new URL(location.href);
            current.searchParams.delete('ai');
            history.replaceState(null, '', current);
            await finishAiImport(selected);
          }
        } catch (error) {
          status.textContent = error.message;
          status.hidden = false;
        }
      }
      applyAiImport();
    }
  }

  if (!home) {
    let board;
    try {
      board = readBoards().find(({ id }) => id === selected);
    } catch {
      // A denied or unreadable workspace has no available board.
    }
    const context = { board, parentId, childId: parameters.get('child'), page: boardPage, save: updateBoard, download };
    if (editor) workspaceNoteEditor({ ...context, root: editor });
    else renderBoard(board);
    return;
  }

  const list = document.querySelector('#board-list');
  const count = document.querySelector('#board-count');
  const dialog = document.querySelector('#new-board');
  const nameInput = document.querySelector('#board-name');
  const deleteDialog = document.querySelector('#delete-board');
  const deleteForm = document.querySelector('#delete-board-form');
  const cancelDelete = document.querySelector('#cancel-delete-board');
  const confirmDelete = deleteForm.querySelector('[type="submit"]');
  const deleteError = deleteForm.querySelector('[role="alert"]');
  let deleteTarget = null;
  let deleteTrigger = null;
  const fileInput = document.querySelector('#board-file');
  const sqliteMime = 'application/vnd.sqlite3';
  const sqliteLimit = 16 * 1024 * 1024;
  let boardDrag = null;
  let savingOrder = false;
  let blockedDragClick = false;
  const toast = document.querySelector('#workspace-toast');
  const toastStatus = toast.querySelector('[role="status"]');
  const toastAlert = toast.querySelector('[role="alert"]');
  const toastClose = toast.querySelector('button');
  let toastTimer;
  let toastTrigger;

  function dismissToast() {
    clearTimeout(toastTimer);
    if (document.activeElement === toastClose) {
      const restore = toastTrigger?.isConnected && !toastTrigger.disabled ? toastTrigger : list.querySelector('.add-card');
      restore.focus({ preventScroll: true });
    }
    toast.classList.remove('is-visible');
    toastStatus.textContent = '';
    toastAlert.textContent = '';
    toastClose.hidden = true;
  }

  function notifyHome(message, kind = 'success') {
    dismissToast();
    toastTrigger = document.activeElement;
    const error = kind === 'error';
    (error ? toastAlert : toastStatus).textContent = message;
    toastClose.hidden = !error;
    toast.classList.add('is-visible');
    if (kind === 'success') toastTimer = setTimeout(dismissToast, 3000);
  }
  toastClose.addEventListener('click', dismissToast);
  if (homeLoadError) notifyHome(homeLoadError, 'error');

  async function moveBoard(id, targetId, { side, restoreFocus = false } = {}) {
    if (savingOrder || id === targetId) return;
    const boards = readBoards();
    const before = boards.map((board) => board.id);
    const from = before.indexOf(id);
    const targetIndex = before.indexOf(targetId);
    if (from < 0 || targetIndex < 0) return;
    const after = before.slice();
    after.splice(from, 1);
    const to = side ? after.indexOf(targetId) + (side === 'after' ? 1 : 0) : targetIndex;
    if (to === from) return;
    after.splice(to, 0, id);
    savingOrder = true;
    try {
      await store.reorder(before, after);
      renderBoards();
      notifyHome(boards.find((board) => board.id === id).name + ' · ' + (to + 1) + '번째로 이동했습니다.');
      if (restoreFocus) {
        const card = [...list.querySelectorAll('.workspace-board-card')].find((item) => item.dataset.boardId === id);
        card?.querySelector('.board-grip').focus();
      }
    } catch (error) {
      notifyHome(error.message, 'error');
    } finally {
      savingOrder = false;
    }
  }

  list.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0 || savingOrder) return;
    const grip = event.target.closest('.board-grip');
    if (!grip && (event.pointerType !== 'mouse' || event.target.closest('button'))) return;
    const card = event.target.closest('.workspace-board-card');
    if (card) boardDrag = { card, pointerId: event.pointerId, x: event.clientX, y: event.clientY };
  });
  list.addEventListener('dragstart', (event) => {
    if (event.target.closest('.workspace-board-card')) event.preventDefault();
  });

  function boardInsertion(x, y) {
    const bounds = list.getBoundingClientRect();
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return null;
    const cards = [...list.querySelectorAll('.workspace-board-card')].map((card) => ({
      card, rect: card.getBoundingClientRect(),
    }));
    if (!cards.length) return null;
    const rows = [];
    for (const entry of cards) {
      const row = rows.at(-1);
      if (row?.[0].rect.top === entry.rect.top) row.push(entry);
      else rows.push([entry]);
    }
    const vertical = rows.every((row) => row.length === 1) &&
      getComputedStyle(list).gridTemplateColumns.split(' ').length === 1;
    for (const row of rows) {
      const { rect, card } = row[0];
      if (vertical) {
        if (y < (rect.top + rect.bottom) / 2) return { card, side: 'before', edge: 'top' };
        continue;
      }
      if (y < rect.top) return { card, side: 'before', edge: 'top' };
      if (y > rect.bottom) continue;
      const next = row.find((entry) => x < (entry.rect.left + entry.rect.right) / 2);
      if (next) return { card: next.card, side: 'before', edge: 'left' };
      return { card: row.at(-1).card, side: 'after', edge: 'right' };
    }
    return { card: cards.at(-1).card, side: 'after', edge: 'bottom' };
  }

  function clearBoardInsertion(drag) {
    if (drag.insertion) delete drag.insertion.card.dataset.dropEdge;
  }

  window.addEventListener('pointermove', (event) => {
    const drag = boardDrag;
    if (!drag || drag.pointerId !== event.pointerId || !drag.card.isConnected) return;
    if (!drag.active) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 7) return;
      drag.active = true;
      const rect = drag.card.getBoundingClientRect();
      drag.offsetX = drag.x - rect.left;
      drag.offsetY = drag.y - rect.top;
      drag.preview = drag.card.cloneNode(true);
      drag.preview.classList.add('board-drag-preview');
      drag.preview.setAttribute('aria-hidden', 'true');
      drag.preview.inert = true;
      drag.preview.style.width = rect.width + 'px';
      drag.preview.style.height = rect.height + 'px';
      document.body.append(drag.preview);
      drag.card.classList.add('board-dragging');
      list.setPointerCapture(event.pointerId);
    }
    drag.preview.style.transform = 'translate(' + (event.clientX - drag.offsetX + 12) + 'px, ' +
      (event.clientY - drag.offsetY + 12) + 'px)';
    clearBoardInsertion(drag);
    drag.insertion = boardInsertion(event.clientX, event.clientY);
    if (drag.insertion) drag.insertion.card.dataset.dropEdge = drag.insertion.edge;
  });
  function finishBoardDrag(event) {
    const drag = boardDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    boardDrag = null;
    drag.card.classList.remove('board-dragging');
    drag.preview?.remove();
    clearBoardInsertion(drag);
    if (!drag.active || event.type !== 'pointerup') return;
    blockedDragClick = true;
    setTimeout(() => { blockedDragClick = false; }, 0);
    const insertion = boardInsertion(event.clientX, event.clientY);
    if (drag.card.isConnected && insertion) {
      void moveBoard(drag.card.dataset.boardId, insertion.card.dataset.boardId, { side: insertion.side });
    }
  }
  window.addEventListener('pointerup', finishBoardDrag);
  window.addEventListener('pointercancel', finishBoardDrag);
  list.addEventListener('lostpointercapture', (event) => {
    if (event.target === list) finishBoardDrag(event);
  });
  list.addEventListener('click', (event) => {
    if (!blockedDragClick) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  function readSqliteFile(file) {
    if (file.size > sqliteLimit) throw new Error('SQLite 파일은 16MB까지 가져올 수 있습니다.');
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',', 2)[1]);
      reader.onerror = () => reject(new Error('SQLite 파일을 읽을 수 없습니다.'));
      reader.readAsDataURL(file);
    });
  }

  const todoDialog = document.querySelector('#board-todos');

  function boardTodoCounts(board, today) {
    const pending = [];
    function collect(node, key, parentId) {
      for (const todo of workspaceTodos(node)) {
        if (todo.done) continue;
        const query = new URLSearchParams({ board: board.id, focus: key });
        if (parentId !== undefined) query.set('node', parentId);
        pending.push({
          title: todo.title, node: node.title ?? node.name,
          due: typeof todo.due === 'string' ? todo.due : '',
          href: (parentId === undefined ? '1' : '2') + '/code.html?' + query,
        });
      }
    }
    for (const parent of board.graph.nodes) {
      collect(parent, parent.id);
      for (const child of workspaceChildRecords(board.graph, parent)) {
        if (!child.reference) collect(child.node, child.key, parent.id);
      }
    }
    pending.sort((a, b) => (a.due || '99999').localeCompare(b.due || '99999'));
    const overdue = pending.filter((item) => item.due && item.due < today);
    const counts = document.createElement('div');
    counts.className = 'board-todo-counts';
    for (const [label, items] of [['남은 할 일', pending], ['기한 지남', overdue]]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label + ' ' + items.length + '개';
      button.disabled = !items.length;
      button.addEventListener('click', () => {
        todoDialog.querySelector('h2').textContent = board.name + ' · ' + label;
        const rows = items.map((item) => {
          const row = document.createElement('li');
          const link = document.createElement('a');
          link.href = item.href;
          link.textContent = item.title;
          const detail = document.createElement('small');
          detail.textContent = item.node + ' · ' + (item.due || '마감일 없음');
          link.append(detail);
          row.append(link);
          return row;
        });
        todoDialog.querySelector('ul').replaceChildren(...rows);
        todoDialog.showModal();
      });
      counts.append(button);
    }
    return counts;
  }

  function renderBoards() {
    const boards = readBoards();
    const today = workspaceLocalDate();
    list.querySelectorAll('.workspace-board-card').forEach((card) => card.remove());
    for (const board of boards) {
      const link = document.createElement('a');
      link.className = 'board-card';
      link.href = '1/code.html?board=' + encodeURIComponent(board.id);
      const title = document.createElement('h2');
      title.textContent = board.name;
      const detail = document.createElement('p');
      detail.className = 'board-meta';
      detail.textContent = '노드 ' + board.graph.nodes.length + '개';
      link.append(title);
      const card = document.createElement('div');
      card.className = 'workspace-board-card';
      card.dataset.boardId = board.id;
      const footer = document.createElement('div');
      footer.className = 'board-footer';
      const actions = document.createElement('div');
      actions.className = 'board-actions';
      const grip = document.createElement('button');
      grip.type = 'button';
      grip.className = 'board-grip secondary';
      grip.title = '드래그하거나 방향키로 순서 변경';
      grip.setAttribute('aria-label', board.name + ' 순서 변경');
      grip.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown ArrowLeft ArrowRight');
      grip.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M8 6h8M8 12h8M8 18h8"/></svg>';
      grip.addEventListener('keydown', (event) => {
        if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const current = readBoards();
        const index = current.findIndex(({ id }) => id === board.id);
        const step = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1;
        const target = current[index + step];
        if (target) void moveBoard(board.id, target.id, { restoreFocus: true });
      });
      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'board-export';
      save.title = 'SQLite 내보내기';
      save.setAttribute('aria-label', board.name + ' SQLite 내보내기');
      save.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/></svg>';
      save.addEventListener('click', async () => {
        save.disabled = true;
        try {
          const { file } = await store.exportSqlite(board.id);
          download(board.name, 'sqlite3', file, sqliteMime);
        } catch (error) {
          notifyHome(error.message, 'error');
        } finally {
          save.disabled = false;
        }
      });
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'board-delete';
      remove.title = '보드 삭제';
      remove.setAttribute('aria-label', board.name + ' 보드 삭제');
      remove.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5"/></svg>';
      remove.addEventListener('click', () => {
        deleteTarget = board;
        deleteTrigger = remove;
        document.querySelector('#delete-board-name').textContent = board.name;
        deleteError.textContent = '';
        deleteDialog.showModal();
      });
      actions.append(grip, save, remove);
      footer.append(detail, actions);
      card.append(link, boardTodoCounts(board, today), footer);
      list.insertBefore(card, list.querySelector('.add-card'));
    }
    count.textContent = '총 ' + boards.length + '개 보드';
  }

  async function addBoard(name, graph, receipt, recordCreation = true) {
    const board = await store.create({ id: crypto.randomUUID(), name, graph, ...(receipt ? { aiImports: [receipt] } : {}) }, recordCreation);
    renderBoards();
    return board;
  }

  cancelDelete.addEventListener('click', () => deleteDialog.close());
  deleteDialog.addEventListener('cancel', (event) => {
    if (confirmDelete.disabled) event.preventDefault();
  });
  deleteDialog.addEventListener('close', () => {
    if (deleteDialog.open) return;
    (deleteTrigger?.isConnected ? deleteTrigger : list.querySelector('.add-card')).focus({ preventScroll: true });
    deleteTarget = null;
    deleteTrigger = null;
  });
  deleteForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!deleteTarget || confirmDelete.disabled) return;
    const board = deleteTarget;
    confirmDelete.disabled = cancelDelete.disabled = true;
    deleteError.textContent = '';
    try {
      await store.remove(board);
      renderBoards();
      deleteDialog.close();
      notifyHome('보드를 삭제했습니다.');
    } catch (error) {
      deleteError.textContent = error.message;
    } finally {
      confirmDelete.disabled = cancelDelete.disabled = false;
    }
  });

  for (const button of document.querySelectorAll('[data-create]')) {
    button.addEventListener('click', () => { nameInput.value = ''; dialog.showModal(); });
  }
  document.querySelector('#cancel-board').addEventListener('click', () => dialog.close());
  let creatingBoard = false;
  document.querySelector('#new-board-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (creatingBoard) return;
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.focus();
      return;
    }
    creatingBoard = true;
    try {
      await addBoard(name, { version: 1, nodes: [], edges: [] });
      notifyHome('새 보드를 만들었습니다.');
      dialog.close();
    } catch (error) {
      dialog.querySelector('[role="alert"]').textContent = error.message;
    } finally {
      creatingBoard = false;
    }
  });

  const importButton = document.querySelector('#import-board');
  const refreshButton = document.querySelector('#refresh-boards');
  refreshButton.addEventListener('click', async () => {
    if (refreshButton.disabled) return;
    const hadFocus = document.activeElement === refreshButton;
    refreshButton.disabled = true;
    list.setAttribute('aria-busy', 'true');
    try {
      if (workspaceReady) await store.refresh();
      else {
        await store.initialize();
        workspaceReady = true;
      }
      renderBoards();
      notifyHome('보드 목록을 새로고침했습니다.');
    } catch (error) {
      notifyHome(error.message, 'error');
    } finally {
      refreshButton.disabled = false;
      list.removeAttribute('aria-busy');
      if (hadFocus && document.activeElement === document.body) refreshButton.focus({ preventScroll: true });
    }
  });
  importButton.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    importButton.disabled = true;
    try {
      const header = await file.slice(0, 16).text();
      if (header === 'SQLite format 3\0' || /\.(?:sqlite3?|db)$/i.test(file.name)) {
        await store.importSqlite(await readSqliteFile(file));
        renderBoards();
        notifyHome('SQLite에서 새 보드를 가져왔습니다.');
        return;
      }
      let graph;
      try {
        graph = JSON.parse(await file.text());
      } catch {
        throw new Error('NSON 또는 JSON 보드 파일을 읽을 수 없습니다.');
      }
      validateGraph(graph);
      const name = typeof graph.title === 'string' && graph.title.trim() ? graph.title.trim() : file.name.replace(/\.(?:nson|json)$/i, '');
      await addBoard(name, graph, undefined, false);
      notifyHome('보드를 가져왔습니다.');
    } catch (error) {
      notifyHome(error.message, 'error');
    } finally {
      fileInput.value = '';
      importButton.disabled = false;
    }
  });
  if (aiImport) {
    async function createAiBoard() {
      notifyHome('AI가 작성한 보드를 불러오는 중입니다.', 'progress');
      try {
        const job = await readAiImport();
        if (job.board) throw new Error('이 작업은 기존 보드에서 열어야 합니다.');
        const board = await withAiLock(async () => {
          await store.refresh();
          return readBoards().find((entry) => entry.aiImports?.includes(aiImport)) ??
            addBoard(job.graph.title, rekeyAiGraph(job.graph), aiImport);
        });
        await finishAiImport(board.id);
        location.replace('1/code.html?board=' + encodeURIComponent(board.id));
      } catch (error) {
        notifyHome(error.message, 'error');
      }
    }
    createAiBoard();
  }
  try {
    renderBoards();
  } catch {
    notifyHome('보드 목록을 열 수 없습니다.', 'error');
  }
})();
